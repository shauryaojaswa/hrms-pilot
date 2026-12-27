import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { DayStatus } from '@hrms/payroll-engine';
import readXlsxFile from 'read-excel-file/node';
import { cellToString, sheetToRecords, type SheetContents } from '@hrms/importers';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { isDateString, isUuid } from '../common/validation.js';
import {
  detectWideAttendanceSheet,
  readWideAttendance,
  type WideSheet,
  type WideSheetLayout,
} from './wide-attendance.js';

const DAY_STATUSES: readonly DayStatus[] = [
  'PRESENT','HALF_DAY','ABSENT','WEEKLY_OFF','HOLIDAY','PAID_LEAVE','LOP_LEAVE','ON_DUTY','WFH','MATERNITY',
];

export function isValidDayStatus(v: unknown): v is DayStatus {
  return typeof v === 'string' && (DAY_STATUSES as readonly string[]).includes(v);
}

function saneDate(value: string): boolean {
  if (!isDateString(value)) return false;
  const y = Number(value.slice(0, 4));
  return y >= 1900 && y <= 2100;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

export interface AttendanceDayRow {
  employeeId: string;
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
  firstInAt?: string | null;
  lastOutAt?: string | null;
}

/**
 * A day of a file, checked and ready to write.
 *
 * `row` is the row of the FILE the day came from: the row of the sheet for
 * the wide format, and the row of the record for the long one. It is what
 * an error names.
 */
interface DayToWrite {
  row: number;
  employeeCode: string;
  employeeId: string;
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
  firstIn: string | null;
  lastOut: string | null;
}

export interface AttendanceDayApi {
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
  firstInAt?: string | null;
  lastOutAt?: string | null;
}

export interface AttendanceSummaryApi {
  presentDays: number;
  halfDays: number;
  absentDays: number;
  lopLeaveDays: number;
  paidLeaveDays: number;
  weeklyOffDays: number;
  holidayDays: number;
  onDutyDays: number;
  otMinutes: number;
}

export interface CreateRegularizationRequest {
  employeeId: string;
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes?: number;
  reason: string;
}

/**
 * What an attendance import did.
 *
 * `inserted` - day rows that did not exist.
 * `updated`   - day rows whose value CHANGED (a corrected cell, not a
 *               duplicate). The import is an upsert, so a correction lands.
 * `duplicates`- day rows that were already there and said the same thing.
 * `rejected`  - rows that were refused, each with a reason naming the row.
 * `errors`    - every problem, each with the row it is on.
 *
 * A file in the LONG format (`employee_code`, `date`, `status` - one row per
 * employee per day) answers with exactly these five fields, as it always
 * has. A file in the client's WIDE format (one row per employee, a column
 * per day) answers with these five AND with the extra fields below, because
 * a wide file carries more than a row count: it carries cells that could not
 * be read and totals that disagree with the cells they count.
 */
export interface AttendanceImportResult {
  inserted: number;
  updated: number;
  duplicates: number;
  rejected: number;
  errors: { row: number; message: string }[];
  /** Which layout the file was read as. Absent for the long format. */
  format?: 'wide';
  /** The sheet the attendance was read from (the wide format only). */
  sheet?: string;
  /** The employee rows the sheet carried (the wide format only). */
  rows?: number;
  /** The employee rows that matched an employee of this tenant. */
  rowsImported?: number;
  /** Cells whose status could not be read - never guessed. */
  unreadableCells?: number;
  /** The sheet's own totals that disagree with the cells they count. */
  summaryMismatches?: number;
}

@Injectable()
export class AttendanceService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private summaryFromDays(days: { status: DayStatus; otMinutes: number }[]): AttendanceSummaryApi {
    const s: AttendanceSummaryApi = {
      presentDays: 0, halfDays: 0, absentDays: 0, lopLeaveDays: 0,
      paidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, onDutyDays: 0, otMinutes: 0,
    };
    for (const d of days) {
      switch (d.status) {
        case 'PRESENT': s.presentDays++; break;
        case 'HALF_DAY': s.halfDays++; break;
        case 'ABSENT': s.absentDays++; break;
        case 'LOP_LEAVE': s.lopLeaveDays++; break;
        case 'PAID_LEAVE': s.paidLeaveDays++; break;
        case 'WEEKLY_OFF': s.weeklyOffDays++; break;
        case 'HOLIDAY': s.holidayDays++; break;
        case 'ON_DUTY':
        case 'WFH':
        case 'MATERNITY':
          s.onDutyDays++; break;
      }
      s.otMinutes += d.otMinutes;
    }
    return s;
  }

  async getSheet(context: TenantContext, employeeId: string, periodStart: string, periodEnd: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    if (!saneDate(periodStart)) throw new BadRequestException('periodStart must be a YYYY-MM-DD date');
    if (!saneDate(periodEnd)) throw new BadRequestException('periodEnd must be a YYYY-MM-DD date');
    if (periodStart > periodEnd) throw new BadRequestException('periodStart must be <= periodEnd');

    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `SELECT day_date, status, worked_minutes, ot_minutes, first_in_at, last_out_at
           FROM attendance_days
          WHERE employee_id = $1 AND day_date BETWEEN $2 AND $3
          ORDER BY day_date`,
        [employeeId, periodStart, periodEnd],
      );
      const days: AttendanceDayApi[] = rows.map((r) => ({
        date: String(r.day_date),
        status: r.status as DayStatus,
        workedMinutes: Number(r.worked_minutes ?? 0),
        otMinutes: Number(r.ot_minutes ?? 0),
        firstInAt: r.first_in_at ? new Date(r.first_in_at).toISOString() : null,
        lastOutAt: r.last_out_at ? new Date(r.last_out_at).toISOString() : null,
      }));
      const summary = this.summaryFromDays(days);
      return { days, summary };
    });
  }

  async upsertDays(context: TenantContext, days: AttendanceDayRow[]): Promise<{ written: number }> {
    if (!Array.isArray(days) || days.length === 0) throw new BadRequestException('days must be a non-empty array');
    for (const d of days) {
      if (!isUuid(d.employeeId)) throw new BadRequestException(`invalid employeeId "${d.employeeId}"`);
      if (!saneDate(d.date)) throw new BadRequestException(`invalid date "${d.date}"`);
      if (!isValidDayStatus(d.status)) throw new BadRequestException(`unknown status "${d.status}"`);
      if (!isNonNegInt(d.workedMinutes)) throw new BadRequestException(`workedMinutes must be a non-negative integer (got "${d.workedMinutes}")`);
      if (!isNonNegInt(d.otMinutes)) throw new BadRequestException(`otMinutes must be a non-negative integer (got "${d.otMinutes}")`);
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      let written = 0;
      for (const d of days) {
        // A locked day may not be modified by manual upsert either - refuse
        // cleanly with a 400 before the row write (the DB lock trigger stays
        // in force as the last line of defence). Import checks the same rule.
        const lockRow = await client.query<{ locked_at: unknown }>(
          `SELECT locked_at FROM attendance_days
            WHERE tenant_id = $1 AND employee_id = $2 AND day_date = $3`,
          [context.tenantId, d.employeeId, d.date],
        );
        if (lockRow.rows[0]?.locked_at) {
          throw new BadRequestException(`the day ${d.date} is locked - a locked day may only be unlocked, so it was not modified`);
        }
        await client.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, first_in_at, last_out_at, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'manual',now())
           ON CONFLICT (tenant_id, employee_id, day_date) DO UPDATE SET
             status = EXCLUDED.status,
             first_in_at = EXCLUDED.first_in_at,
             last_out_at = EXCLUDED.last_out_at,
             worked_minutes = EXCLUDED.worked_minutes,
             ot_minutes = EXCLUDED.ot_minutes,
             computed_version = 'manual',
             computed_at = now()`,
          [context.tenantId, d.employeeId, d.date, d.status,
            d.firstInAt ?? null, d.lastOutAt ?? null, d.workedMinutes, d.otMinutes],
        );
        written++;
      }
      return { written };
    });
  }

  async importCsv(context: TenantContext, csv: string): Promise<AttendanceImportResult> {
    const { headers, records } = parseCsvLocal(csv);
    return this.importRecords(context, headers, records);
  }

  /**
   * The same import, from a real workbook.
   *
   * A workbook is read into the SAME records the CSV parser produces, so
   * from there the two are one implementation: the same column mappings, the
   * same validation, the same counts, the same errors - and the same refusal
   * to create an employee that does not exist.
   *
   * The client, though, does not send that shape. They send a MATRIX: one
   * row per employee and a column per day, and they call the sheet whatever
   * the month was called (`Attendence`, `Attendance`, `Sheet1`, `Sheet2`).
   * So the workbook is read sheet by sheet, and the attendance sheet is
   * found BY ITS SHAPE - an identity column, a run of date columns, and day
   * cells that carry the client's letters. A file that carries the long
   * headers is still the long format, and behaves exactly as it always has.
   */
  async importXlsx(context: TenantContext, workbook: Buffer): Promise<AttendanceImportResult> {
    if (!Buffer.isBuffer(workbook) || workbook.length === 0) {
      throw new BadRequestException('an .xlsx body is required (send the workbook itself)');
    }
    let sheets: { sheet: string; data: ReadonlyArray<ReadonlyArray<unknown>> }[];
    try {
      sheets = await readXlsxFile(workbook);
    } catch (error) {
      throw new BadRequestException(
        `the workbook could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // The first sheet, read the way the CSV parser reads it: the header row
    // kept apart, the records under it.
    const first = sheets[0];
    const contents: SheetContents = {
      headers: (first?.data[0] ?? []).map((cell) => cellToString(cell)),
      records: first ? sheetToRecords(first.data) : [],
    };

    // The long format wins when the first sheet carries its headers: a file
    // that has always imported must keep importing exactly as before.
    if (hasLongHeaders(contents.headers)) {
      return this.importRecords(context, contents.headers, contents.records);
    }

    // Otherwise the attendance sheet is looked for BY ITS SHAPE, in every
    // sheet of the workbook - never by its name.
    const layout = detectWideAttendanceSheet(
      sheets.map((sheet): WideSheet => ({ name: sheet.sheet, rows: sheet.data })),
    );
    if (layout) return this.importWideAttendance(context, layout);

    // Neither shape: the long import says what is missing, as it always did.
    return this.importRecords(context, contents.headers, contents.records);
  }

  /**
   * The wide format: one row per employee, a column per day.
   *
   * THE RULE is the same as the long format's: an attendance file creates
   * NOBODY. Every row is matched against the employees the tenant already
   * has, by their employee code, and a row that matches none is an ERROR
   * naming the row - not a new employee.
   *
   * What is different is what a wide file can say wrong. A cell may hold a
   * letter nobody knows: that cell is REPORTED and that one day is not
   * imported - it is never read as "present". And the sheet's own totals
   * (`Total P`, `Total A`, ...) are a CHECK and not an input: they are
   * counted from the day cells and compared, and a disagreement is
   * REPORTED. The day cells are still imported - the totals do not decide
   * what happened on a day, they only say whether the sheet agrees with
   * itself.
   */
  private async importWideAttendance(
    context: TenantContext,
    layout: WideSheetLayout,
  ): Promise<AttendanceImportResult> {
    const read = readWideAttendance(layout);
    const errors: { row: number; message: string }[] = [...read.errors];

    // The codes the sheet names, resolved against the employees that ALREADY
    // EXIST. Nothing is created here.
    const codeToId = await this.resolveEmployeeIds(
      context,
      new Set(read.rows.map((row) => row.code)),
    );

    const toWrite: DayToWrite[] = [];
    const claimed = new Map<string, number>();
    let rowsRejected = 0;
    let daysRejected = 0;

    for (const row of read.rows) {
      const employeeId = codeToId.get(row.code);
      if (!employeeId) {
        rowsRejected += 1;
        errors.push({
          row: row.row,
          message:
            `unknown employee_code "${row.code}" - no employee of this tenant carries that code. ` +
            'The row was NOT imported and no employee was created.',
        });
        continue;
      }
      for (const day of row.days) {
        // Two columns for the same day is a mistake in the sheet, and a
        // mistake that silently picks a winner is a mistake that is paid for.
        const key = `${employeeId}|${day.date}`;
        const firstRow = claimed.get(key);
        if (firstRow !== undefined) {
          daysRejected += 1;
          errors.push({
            row: row.row,
            message:
              `the sheet carries two days for ${row.code} on ${day.date} ` +
              `(the first is on row ${firstRow}) - only the first was imported`,
          });
          continue;
        }
        claimed.set(key, row.row);
        toWrite.push({
          row: row.row,
          employeeCode: row.code,
          employeeId,
          date: day.date,
          status: day.status,
          workedMinutes: 0,
          otMinutes: 0,
          firstIn: null,
          lastOut: null,
        });
      }
    }

    const written = await this.writeDays(context, toWrite);

    return {
      inserted: written.inserted,
      updated: written.updated,
      duplicates: written.duplicates,
      rejected: rowsRejected + daysRejected + written.rejected,
      errors: [...errors, ...written.errors],
      format: 'wide',
      sheet: layout.sheet.name,
      rows: read.rows.length,
      rowsImported: read.rows.length - rowsRejected,
      unreadableCells: read.unreadableCells,
      summaryMismatches: read.summaryMismatches,
    };
  }

  /**
   * The employees of this tenant, by their employee code.
   *
   * The codes come from the file; the employees come from the tenant. A code
   * that matches nobody is simply not in the map - and the caller reports it.
   * NOTHING is created here: the employee master is the only place an
   * employee may be created.
   */
  private async resolveEmployeeIds(
    context: TenantContext,
    codes: Set<string>,
  ): Promise<Map<string, string>> {
    const codeToId = new Map<string, string>();
    if (codes.size === 0) return codeToId;
    await this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{ id: string; employee_code: string }>(
        `SELECT id, employee_code FROM employees
          WHERE tenant_id = $1 AND employee_code = ANY($2::text[])`,
        [context.tenantId, [...codes]],
      );
      for (const row of rows) codeToId.set(row.employee_code, row.id);
    });
    return codeToId;
  }

  /**
   * The attendance import itself.
   *
   * THE RULE: an attendance file creates NOBODY. Every row is matched against
   * the employees the tenant already has, by their employee code, and a row
   * that matches none is an ERROR naming the row - not a new employee.
   *
   * The generic importer (`POST /v1/importers/:source`) creates employees on
   * purpose: that is how 200 employees arrive at once. But an ATTENDANCE file
   * is not an employee file, and a mistyped code in it must not become a
   * person who then joins the payroll. The employee master is the only place
   * an employee may be created.
   *
   * The write is an UPSERT, not `DO NOTHING`: a corrected cell used to be
   * skipped silently, which is how a wrong day stayed wrong for a whole
   * month. A locked day may only be unlocked (the database says so), so a row
   * that touches one is refused, naming the day.
   */
  private async importRecords(
    context: TenantContext,
    headers: string[],
    records: Record<string, string>[],
  ): Promise<AttendanceImportResult> {
    // The header decides which columns the file carries. The names are
    // compared with the spaces and underscores removed, so "Employee Code",
    // "employee_code" and "EmployeeCode" are the same column.
    const normalised = headers.map((header) => header.trim().toLowerCase().replace(/[\s_]/g, ''));
    const hasColumn = (name: string): boolean => normalised.includes(name);
    if (!hasColumn('employeecode')) {
      throw new BadRequestException('the file header must contain employee_code');
    }
    if (!hasColumn('date')) {
      throw new BadRequestException('the file header must contain date');
    }
    if (!hasColumn('status')) {
      throw new BadRequestException('the file header must contain status');
    }

    const errors: { row: number; message: string }[] = [];
    let rejected = 0;

    // The codes the file names, resolved against the employees that ALREADY
    // EXIST. Nothing is created here.
    const codes = new Set<string>();
    for (const record of records) {
      const code = getField(record, 'employee_code', 'employee code', 'employeecode');
      if (code) codes.add(code);
    }
    const codeToId = await this.resolveEmployeeIds(context, codes);

    // Every row is checked before anything is written: one bad row must not
    // take the rest of the file with it.
    const toWrite: DayToWrite[] = [];
    const claimed = new Map<string, number>();

    records.forEach((record, index) => {
      // The header is row 1, so the first record is row 2.
      const rowNo = index + 2;
      const code = getField(record, 'employee_code', 'employee code', 'employeecode');
      const date = getField(record, 'date');
      const statusRaw = getField(record, 'status');
      if (!code) { errors.push({ row: rowNo, message: 'missing employee_code' }); rejected++; return; }
      if (!date) { errors.push({ row: rowNo, message: 'missing date' }); rejected++; return; }
      if (!statusRaw) { errors.push({ row: rowNo, message: 'missing status' }); rejected++; return; }

      const employeeId = codeToId.get(code);
      if (!employeeId) {
        errors.push({
          row: rowNo,
          message:
            `unknown employee_code "${code}" - no employee of this tenant carries that code. ` +
            'The row was NOT imported and no employee was created.',
        });
        rejected++;
        return;
      }
      if (!saneDate(date)) { errors.push({ row: rowNo, message: `invalid date "${date}"` }); rejected++; return; }

      // The engine's exact vocabulary. "Present " or "P" is a row error, not
      // a guess: a guess about a day is a guess about a day's pay.
      const status = statusRaw.trim().toUpperCase() as DayStatus;
      if (!isValidDayStatus(status)) {
        errors.push({ row: rowNo, message: `unknown status "${statusRaw}"` });
        rejected++;
        return;
      }

      const workedRaw = getField(record, 'worked_minutes', 'worked minutes', 'workedminutes');
      const otRaw = getField(record, 'ot_minutes', 'ot minutes', 'otminutes');
      const workedMinutes = workedRaw === '' ? 0 : Number(workedRaw);
      const otMinutes = otRaw === '' ? 0 : Number(otRaw);
      if (!Number.isInteger(workedMinutes) || workedMinutes < 0) {
        errors.push({ row: rowNo, message: `invalid worked_minutes "${workedRaw}"` });
        rejected++;
        return;
      }
      if (!Number.isInteger(otMinutes) || otMinutes < 0) {
        errors.push({ row: rowNo, message: `invalid ot_minutes "${otRaw}"` });
        rejected++;
        return;
      }

      const firstInRaw = getField(record, 'first_in', 'first in', 'firstin');
      const lastOutRaw = getField(record, 'last_out', 'last out', 'lastout');
      const firstIn = firstInRaw ? localTimeOn(date, firstInRaw) : null;
      if (firstInRaw && !firstIn) {
        errors.push({ row: rowNo, message: `invalid first_in "${firstInRaw}" (expected HH:mm)` });
        rejected++;
        return;
      }
      const lastOut = lastOutRaw ? localTimeOn(date, lastOutRaw) : null;
      if (lastOutRaw && !lastOut) {
        errors.push({ row: rowNo, message: `invalid last_out "${lastOutRaw}" (expected HH:mm)` });
        rejected++;
        return;
      }

      // Two rows for the same employee and date is an operator mistake, and a
      // mistake that silently picks a winner is a mistake that is paid for.
      const key = `${employeeId}|${date}`;
      const firstRow = claimed.get(key);
      if (firstRow !== undefined) {
        errors.push({
          row: rowNo,
          message: `the file carries two rows for ${code} on ${date} (the first is row ${firstRow})`,
        });
        rejected++;
        return;
      }
      claimed.set(key, rowNo);
      toWrite.push({
        row: rowNo,
        employeeCode: code,
        employeeId,
        date,
        status,
        workedMinutes,
        otMinutes,
        firstIn,
        lastOut,
      });
    });

    const written = await this.writeDays(context, toWrite);

    return {
      inserted: written.inserted,
      updated: written.updated,
      duplicates: written.duplicates,
      rejected: rejected + written.rejected,
      errors: [...errors, ...written.errors],
    };
  }

  /**
   * The write: the days of the file, upserted.
   *
   * Both formats end here, so both formats behave the same way:
   *
   *   • the write is an UPSERT, not `DO NOTHING`: a corrected cell used to be
   *     skipped silently, which is how a wrong day stayed wrong for a whole
   *     month;
   *   • a locked day may only be unlocked (the database says so), so a day
   *     that touches one is refused, naming the day;
   *   • a day that changed is money that changed, so the audit row is written
   *     in the SAME transaction as the change.
   */
  private async writeDays(
    context: TenantContext,
    toWrite: DayToWrite[],
  ): Promise<{ inserted: number; updated: number; duplicates: number; rejected: number; errors: { row: number; message: string }[] }> {
    const errors: { row: number; message: string }[] = [];
    let inserted = 0;
    let updated = 0;
    let duplicates = 0;
    let rejected = 0;

    if (toWrite.length > 0) {
      await this.db.withTenant(context.tenantId, async (client) => {
        // What the tenant already has for these employees and dates: the
        // locked days (which may not be changed) and the values before the
        // import (which the audit names).
        const employeeIds = [...new Set(toWrite.map((day) => day.employeeId))];
        const dates = toWrite.map((day) => day.date).sort();
        const { rows: existing } = await client.query<{
          employee_id: string;
          day_date: string;
          status: string;
          worked_minutes: number;
          ot_minutes: number;
          first_in_at: string | null;
          last_out_at: string | null;
          locked_at: string | null;
        }>(
          `SELECT employee_id, day_date, status, worked_minutes, ot_minutes,
                  first_in_at, last_out_at, locked_at
             FROM attendance_days
            WHERE tenant_id = $1
              AND employee_id = ANY($2::uuid[])
              AND day_date BETWEEN $3::date AND $4::date`,
          [context.tenantId, employeeIds, dates[0], dates[dates.length - 1]],
        );
        const before = new Map<string, (typeof existing)[number]>();
        for (const row of existing) before.set(`${row.employee_id}|${row.day_date}`, row);

        const changed: { employeeCode: string; date: string; from: string | null; to: string }[] = [];

        for (const day of toWrite) {
          const key = `${day.employeeId}|${day.date}`;
          const previous = before.get(key);
          if (previous && previous.locked_at) {
            errors.push({
              row: day.row,
              message:
                `the day ${day.date} for ${day.employeeCode} is locked - a locked day may only be ` +
                'unlocked, so the row was NOT imported',
            });
            rejected++;
            continue;
          }

          // One statement: a new day is inserted, a changed day is updated, and
          // an unchanged day is left alone. `xmax = 0` is how a row that was
          // INSERTED tells itself apart from one that was UPDATED.
          const written = await client.query<{ inserted: boolean }>(
            `INSERT INTO attendance_days
               (tenant_id, employee_id, day_date, status, first_in_at, last_out_at,
                worked_minutes, ot_minutes, computed_version, computed_at)
             VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, 'import', now())
             ON CONFLICT (tenant_id, employee_id, day_date) DO UPDATE SET
               status = EXCLUDED.status,
               first_in_at = EXCLUDED.first_in_at,
               last_out_at = EXCLUDED.last_out_at,
               worked_minutes = EXCLUDED.worked_minutes,
               ot_minutes = EXCLUDED.ot_minutes,
               computed_version = 'import',
               computed_at = now()
             WHERE (attendance_days.status, attendance_days.worked_minutes, attendance_days.ot_minutes,
                    attendance_days.first_in_at, attendance_days.last_out_at)
                   IS DISTINCT FROM
                   (EXCLUDED.status, EXCLUDED.worked_minutes, EXCLUDED.ot_minutes,
                    EXCLUDED.first_in_at, EXCLUDED.last_out_at)
             RETURNING (xmax = 0) AS inserted`,
            [
              context.tenantId,
              day.employeeId,
              day.date,
              day.status,
              day.firstIn,
              day.lastOut,
              day.workedMinutes,
              day.otMinutes,
            ],
          );

          if (written.rowCount === 0) {
            // The row was already there and says the same thing.
            duplicates += 1;
            continue;
          }
          if (written.rows[0]!.inserted) {
            inserted += 1;
            continue;
          }
          updated += 1;
          changed.push({
            employeeCode: day.employeeCode,
            date: day.date,
            from: previous ? `${previous.status}` : null,
            to: day.status,
          });
        }

        // A day that changed is money that changed: the audit row is written
        // in the SAME transaction as the change, so the two cannot drift.
        if (changed.length > 0) {
          await writeAuditLog(client, {
            tenantId: context.tenantId,
            actorId: context.userId,
            action: 'attendance.import.applied',
            entity: 'attendance_import',
            entityId: null,
            before: null,
            after: {
              inserted,
              updated,
              duplicates,
              changed: changed.slice(0, 100),
              changedCount: changed.length,
            },
          });
        }
      });
    }

    return { inserted, updated, duplicates, rejected, errors };
  }

  async getPunches(context: TenantContext, employeeId: string, from: string, to: string) {
    if (!isUuid(employeeId)) throw new BadRequestException('employeeId must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<any>(
        `SELECT id, employee_id, device_id, device_punch_id, punch_type, occurred_at, recorded_at, source, flags
           FROM attendance_punches
          WHERE employee_id = $1 AND occurred_at >= $2 AND occurred_at <= $3
          ORDER BY occurred_at`,
        [employeeId, from, to],
      );
      return rows;
    });
  }

  async lockPeriod(context: TenantContext, periodStart: string, periodEnd: string): Promise<{ locked: number }> {
    if (!saneDate(periodStart)) throw new BadRequestException('periodStart must be a YYYY-MM-DD date');
    if (!saneDate(periodEnd)) throw new BadRequestException('periodEnd must be a YYYY-MM-DD date');
    return this.db.withTenant(context.tenantId, async (client) => {
      // active employees
      const { rows: emps } = await client.query<{ id: string; employee_code: string }>(
        `SELECT id, employee_code FROM employees WHERE status = 'ACTIVE'`,
      );
      const daysInPeriod = countDays(periodStart, periodEnd);
      const missing: string[] = [];
      for (const emp of emps) {
        const { rows: cnt } = await client.query<{ c: string }>(
          `SELECT COUNT(*)::text AS c FROM attendance_days WHERE employee_id = $1 AND day_date BETWEEN $2 AND $3`,
          [emp.id, periodStart, periodEnd],
        );
        if (Number(cnt[0]?.c ?? 0) < daysInPeriod) missing.push(emp.employee_code);
      }
      if (missing.length > 0) {
        throw new BadRequestException(`Cannot lock: missing attendance rows for employees: ${missing.join(', ')}`);
      }
      const { rowCount } = await client.query(
        `UPDATE attendance_days SET locked_at = now() WHERE day_date BETWEEN $1 AND $2 AND locked_at IS NULL`,
        [periodStart, periodEnd],
      );
      return { locked: rowCount ?? 0 };
    });
  }

  // ---------------------------------------------------------------------------
  // Regularizations (maker-checker)
  // ---------------------------------------------------------------------------

  async listRegularizations(
    context: TenantContext,
    filters: { employeeId?: string; status?: string; from?: string; to?: string },
  ) {
    if (filters.employeeId !== undefined && !isUuid(filters.employeeId)) {
      throw new BadRequestException('employeeId must be a uuid');
    }
    if (filters.status !== undefined && !['PENDING', 'APPROVED', 'REJECTED'].includes(filters.status)) {
      throw new BadRequestException('status must be PENDING, APPROVED or REJECTED');
    }
    if (filters.from !== undefined && !saneDate(filters.from)) {
      throw new BadRequestException('from must be a YYYY-MM-DD date');
    }
    if (filters.to !== undefined && !saneDate(filters.to)) {
      throw new BadRequestException('to must be a YYYY-MM-DD date');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const conditions: string[] = [];
      const params: unknown[] = [];
      if (filters.employeeId) { params.push(filters.employeeId); conditions.push(`r.employee_id = $${params.length}`); }
      if (filters.status) { params.push(filters.status); conditions.push(`r.status = $${params.length}`); }
      if (filters.from) { params.push(filters.from); conditions.push(`r.day_date >= $${params.length}`); }
      if (filters.to) { params.push(filters.to); conditions.push(`r.day_date <= $${params.length}`); }
      const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          ${where}
          ORDER BY r.requested_at DESC, r.day_date DESC`,
        params,
      );
      return rows.map((r) => this.mapRegularization(r));
    });
  }

  async createRegularization(context: TenantContext, body: CreateRegularizationRequest) {
    if (!isUuid(body.employeeId)) throw new BadRequestException('employeeId must be a uuid');
    if (!saneDate(body.date)) throw new BadRequestException('date must be a YYYY-MM-DD date');
    if (!isValidDayStatus(body.status)) throw new BadRequestException(`unknown status "${body.status}"`);
    if (!isNonNegInt(body.workedMinutes)) throw new BadRequestException('workedMinutes must be a non-negative integer');
    const ot = body.otMinutes ?? 0;
    if (!isNonNegInt(ot)) throw new BadRequestException('otMinutes must be a non-negative integer');
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (reason.length === 0) throw new BadRequestException('reason is required');

    return this.db.withTenant(context.tenantId, async (client) => {
      // Ensure employee belongs to tenant (RLS also protects, but give a clear error).
      const emp = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE id = $1`,
        [body.employeeId],
      );
      if (!emp.rows[0]) throw new NotFoundException('employee not found');

      // Capture original day state at request time (the correction is not a rewrite).
      const day = await client.query<any>(
        `SELECT status, worked_minutes, ot_minutes, first_in_at, last_out_at, locked_at
           FROM attendance_days
          WHERE employee_id = $1 AND day_date = $2`,
        [body.employeeId, body.date],
      );
      const original = day.rows[0] ?? null;

      // Prevent conflicting pending requests for the same employee/day.
      const pending = await client.query<{ id: string }>(
        `SELECT id FROM attendance_regularizations
          WHERE employee_id = $1 AND day_date = $2 AND status = 'PENDING'
          LIMIT 1`,
        [body.employeeId, body.date],
      );
      if (pending.rows[0]) {
        throw new BadRequestException('a pending regularization already exists for this employee and date');
      }

      const inserted = await client.query<{ id: string }>(
        `INSERT INTO attendance_regularizations
           (tenant_id, employee_id, day_date,
            requested_status, requested_worked_minutes, requested_ot_minutes, reason,
            requested_by, status,
            original_status, original_worked_minutes, original_ot_minutes,
            original_first_in_at, original_last_out_at, original_locked_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'PENDING',$9,$10,$11,$12,$13,$14)
         RETURNING id`,
        [
          context.tenantId, body.employeeId, body.date,
          body.status, body.workedMinutes, ot, reason,
          context.userId,
          original?.status ?? null,
          original ? Number(original.worked_minutes ?? 0) : null,
          original ? Number(original.ot_minutes ?? 0) : null,
          original?.first_in_at ?? null,
          original?.last_out_at ?? null,
          original?.locked_at ?? null,
        ],
      );
      const id = inserted.rows[0]!.id;

      await this.audit(client, context, 'attendance.regularization.requested', id, null, {
        employeeId: body.employeeId,
        date: body.date,
        requested: { status: body.status, workedMinutes: body.workedMinutes, otMinutes: ot },
        reason,
        original: original ? {
          status: original.status,
          workedMinutes: Number(original.worked_minutes ?? 0),
          otMinutes: Number(original.ot_minutes ?? 0),
          lockedAt: original.locked_at,
        } : null,
      });

      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.id = $1`,
        [id],
      );
      return this.mapRegularization(rows[0]);
    });
  }

  private isUnrestricted(ctx: TenantContext): boolean {
    return !ctx.employeeId && !(ctx.entityIds && ctx.entityIds.length);
  }

  private async canApprove(ctx: TenantContext, employeeId: string, client?: any): Promise<boolean> {
    if (this.isUnrestricted(ctx)) return true;
    if (ctx.reportIds && ctx.reportIds.includes(employeeId)) return true;
    if (ctx.entityIds && ctx.entityIds.length) {
      const q = async (c: any) => {
        const r = await c.query(
          `SELECT w.entity_id FROM employees e JOIN work_locations w ON w.tenant_id=e.tenant_id AND w.id=e.location_id WHERE e.tenant_id=$1 AND e.id=$2`,
          [ctx.tenantId, employeeId],
        );
        const eid = r.rows[0]?.entity_id;
        return !!eid && ctx.entityIds!.includes(eid);
      };
      if (client) return q(client);
      return this.db.withTenant(ctx.tenantId, q);
    }
    return false;
  }

  async approveRegularization(context: TenantContext, id: string, decisionNote?: string) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const note = typeof decisionNote === 'string' ? decisionNote.trim() : '';
    return this.db.withTenant(context.tenantId, async (client) => {
      const reqRes = await client.query<any>(
        `SELECT r.id, r.employee_id, r.day_date, r.requested_status, r.requested_worked_minutes,
                r.requested_ot_minutes, r.reason, r.requested_by, r.status,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at
           FROM attendance_regularizations r
          WHERE r.id = $1
          FOR UPDATE`,
        [id],
      );
      const req = reqRes.rows[0];
      if (!req) throw new NotFoundException('regularization not found');
      if (req.status !== 'PENDING') {
        throw new BadRequestException(`regularization is ${req.status}; only a PENDING request can be approved`);
      }
      if (!(await this.canApprove(context, req.employee_id, client))) {
         throw new ForbiddenException('not allowed to act on this employee');
       }
       if (req.requested_by === context.userId) {
        throw new BadRequestException('Maker-checker: the approver must be a different user from the requester.');
      }

      // Read the current day row (the truth at approval time).
      const dayRes = await client.query<any>(
        `SELECT status, worked_minutes, ot_minutes, first_in_at, last_out_at, locked_at
           FROM attendance_days
          WHERE employee_id = $1 AND day_date = $2
          FOR UPDATE`,
        [req.employee_id, req.day_date],
      );
      const current = dayRes.rows[0] ?? null;
      const wasLocked = current?.locked_at != null;

      // Apply the correction. A locked day may only be unlocked; so unlock first,
      // then write the corrected values and re-lock in the same transaction.
      if (current) {
        if (wasLocked) {
          await client.query(
            `UPDATE attendance_days SET locked_at = NULL
              WHERE employee_id = $1 AND day_date = $2 AND locked_at IS NOT NULL`,
            [req.employee_id, req.day_date],
          );
        }
        await client.query(
          `UPDATE attendance_days
              SET status = $3,
                  worked_minutes = $4,
                  ot_minutes = $5,
                  computed_version = 'regularization',
                  computed_at = now(),
                  locked_at = CASE WHEN $6::boolean THEN now() ELSE locked_at END
            WHERE employee_id = $1 AND day_date = $2`,
          [
            req.employee_id,
            req.day_date,
            req.requested_status,
            Number(req.requested_worked_minutes),
            Number(req.requested_ot_minutes),
            wasLocked,
          ],
        );
      } else {
        // No day row existed; insert the corrected day (not locked).
        await client.query(
          `INSERT INTO attendance_days
             (tenant_id, employee_id, day_date, status, worked_minutes, ot_minutes, computed_version, computed_at)
           VALUES ($1,$2,$3,$4,$5,$6,'regularization',now())`,
          [
            context.tenantId,
            req.employee_id,
            req.day_date,
            req.requested_status,
            Number(req.requested_worked_minutes),
            Number(req.requested_ot_minutes),
          ],
        );
      }

      // Mark the request approved with the original values as they were at application time.
      await client.query(
        `UPDATE attendance_regularizations
            SET status = 'APPROVED',
                decided_by = $2,
                decided_at = now(),
                decision_note = $3,
                original_status = $4,
                original_worked_minutes = $5,
                original_ot_minutes = $6,
                original_first_in_at = $7,
                original_last_out_at = $8,
                original_locked_at = $9,
                applied_at = now()
          WHERE id = $1`,
        [
          id,
          context.userId,
          note || null,
          current?.status ?? req.original_status ?? null,
          current ? Number(current.worked_minutes ?? 0) : (req.original_worked_minutes ?? null),
          current ? Number(current.ot_minutes ?? 0) : (req.original_ot_minutes ?? null),
          current?.first_in_at ?? req.original_first_in_at ?? null,
          current?.last_out_at ?? req.original_last_out_at ?? null,
          current?.locked_at ?? req.original_locked_at ?? null,
        ],
      );

      await this.audit(client, context, 'attendance.regularization.approved', id,
        {
          status: current?.status ?? null,
          workedMinutes: current ? Number(current.worked_minutes ?? 0) : null,
          otMinutes: current ? Number(current.ot_minutes ?? 0) : null,
          lockedAt: current?.locked_at ?? null,
        },
        {
          employeeId: req.employee_id,
          date: String(req.day_date),
          status: req.requested_status,
          workedMinutes: Number(req.requested_worked_minutes),
          otMinutes: Number(req.requested_ot_minutes),
          reason: req.reason,
          requestedBy: req.requested_by,
          approvedBy: context.userId,
          unlockedAndRelocked: wasLocked,
        },
      );

      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.id = $1`,
        [id],
      );
      return this.mapRegularization(rows[0]);
    });
  }

  async rejectRegularization(context: TenantContext, id: string, decisionNote?: string) {
    if (!isUuid(id)) throw new BadRequestException('id must be a uuid');
    const note = typeof decisionNote === 'string' ? decisionNote.trim() : '';
    return this.db.withTenant(context.tenantId, async (client) => {
      const reqRes = await client.query<any>(
        `SELECT id, employee_id, day_date, requested_status, requested_worked_minutes, requested_ot_minutes,
                reason, requested_by, status
           FROM attendance_regularizations
          WHERE id = $1
          FOR UPDATE`,
        [id],
      );
      const req = reqRes.rows[0];
      if (!req) throw new NotFoundException('regularization not found');
      if (req.status !== 'PENDING') {
        throw new BadRequestException(`regularization is ${req.status}; only a PENDING request can be rejected`);
      }
      if (!(await this.canApprove(context, req.employee_id, client))) {
         throw new ForbiddenException('not allowed to act on this employee');
       }
       if (req.requested_by === context.userId) {
        throw new BadRequestException('Maker-checker: the approver must be a different user from the requester.');
      }

      await client.query(
        `UPDATE attendance_regularizations
            SET status = 'REJECTED', decided_by = $2, decided_at = now(), decision_note = $3
          WHERE id = $1`,
        [id, context.userId, note || null],
      );

      await this.audit(client, context, 'attendance.regularization.rejected', id,
        { status: 'PENDING' },
        {
          employeeId: req.employee_id,
          date: String(req.day_date),
          requested: { status: req.requested_status, workedMinutes: Number(req.requested_worked_minutes), otMinutes: Number(req.requested_ot_minutes) },
          reason: req.reason,
          requestedBy: req.requested_by,
          rejectedBy: context.userId,
          decisionNote: note || null,
        },
      );

      const { rows } = await client.query<any>(
        `SELECT r.id, r.employee_id, e.employee_code, e.full_name, r.day_date,
                r.requested_status, r.requested_worked_minutes, r.requested_ot_minutes,
                r.reason, r.requested_by, r.requested_at,
                r.status, r.decided_by, r.decided_at, r.decision_note,
                r.original_status, r.original_worked_minutes, r.original_ot_minutes,
                r.original_first_in_at, r.original_last_out_at, r.original_locked_at,
                r.applied_at
           FROM attendance_regularizations r
           JOIN employees e ON e.tenant_id = r.tenant_id AND e.id = r.employee_id
          WHERE r.id = $1`,
        [id],
      );
      return this.mapRegularization(rows[0]);
    });
  }

  private mapRegularization(r: any) {
    return {
      id: r.id,
      employeeId: r.employee_id,
      employeeCode: r.employee_code,
      fullName: r.full_name,
      date: String(r.day_date),
      requestedStatus: r.requested_status,
      requestedWorkedMinutes: Number(r.requested_worked_minutes ?? 0),
      requestedOtMinutes: Number(r.requested_ot_minutes ?? 0),
      reason: r.reason,
      requestedBy: r.requested_by,
      requestedAt: r.requested_at,
      status: r.status,
      decidedBy: r.decided_by,
      decidedAt: r.decided_at,
      decisionNote: r.decision_note,
      originalStatus: r.original_status,
      originalWorkedMinutes: r.original_worked_minutes == null ? null : Number(r.original_worked_minutes),
      originalOtMinutes: r.original_ot_minutes == null ? null : Number(r.original_ot_minutes),
      originalFirstInAt: r.original_first_in_at ? new Date(r.original_first_in_at).toISOString() : null,
      originalLastOutAt: r.original_last_out_at ? new Date(r.original_last_out_at).toISOString() : null,
      originalLockedAt: r.original_locked_at ? new Date(r.original_locked_at).toISOString() : null,
      appliedAt: r.applied_at ? new Date(r.applied_at).toISOString() : null,
    };
  }

  private async audit(
    client: any,
    context: TenantContext,
    action: string,
    entityId: string,
    before: Record<string, unknown> | null,
    after: Record<string, unknown>,
  ): Promise<void> {
    await writeAuditLog(client, {
      tenantId: context.tenantId,
      actorId: context.userId,
      action,
      entity: 'attendance_regularization',
      entityId,
      ...(before !== null ? { before } : {}),
      after,
    });
  }
}

function countDays(start: string, end: string): number {
  const s = new Date(`${start}T00:00:00Z`);
  const e = new Date(`${end}T00:00:00Z`);
  return Math.round((e.getTime() - s.getTime()) / 86400000) + 1;
}

/**
 * The rows of a CSV.
 *
 * A row that is entirely empty is NOT a record: a file usually ends with a
 * few of them, and a workbook drops them too - so the two formats number
 * their rows the same way and the same file gives the same answer whichever
 * way it arrives.
 */
export function parseCsvLocal(csv: string): { headers: string[]; records: Record<string, string>[] } {
  const rows = parseCsvRaw(csv);
  if (rows.length === 0) return { headers: [], records: [] };
  const headers = rows[0]!.map((h) => h.trim());
  const records = rows.slice(1).map((r) => {
    const rec: Record<string, string> = {};
    headers.forEach((h, idx) => {
      // Own data property so a '__proto__' header never drops its cell value.
      Object.defineProperty(rec, h, {
        value: (r[idx] ?? '').trim(),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    });
    return rec;
  }).filter((rec) => Object.values(rec).some((value) => value !== ''));
  return { headers, records };
}

function parseCsvRaw(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let atFieldStart = true;
  const input = text.replace(/^\uFEFF/, '');
  let i = 0;
  while (i < input.length) {
    const ch = input[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') { field += '"'; i += 2; continue; }
        inQuotes = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (atFieldStart && ch === '"') { inQuotes = true; atFieldStart = false; i++; continue; }
    if (ch === ',') { row.push(field); field = ''; atFieldStart = true; i++; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; atFieldStart = true; i++; continue; }
    if (ch === '\r') { i++; continue; }
    field += ch; atFieldStart = false; i++;
  }
  if (field !== '' || row.length > 0) { row.push(field); rows.push(row); }
  while (rows.length > 0 && rows[rows.length - 1]!.every((c) => c.trim() === '')) rows.pop();
  return rows;
}

/**
 * A punch time on a day, as the timestamp the database stores.
 *
 * A file says "09:12"; the column is a timestamp. India is a single time
 * zone (UTC+05:30, no daylight saving), so the local wall-clock time of a
 * work location is that offset - the conversion is exact, and it is the
 * conversion the attendance sheet makes too.
 *
 * Returns null for a time that is not a time, so the caller can refuse the
 * ROW instead of writing a wrong punch.
 */
function localTimeOn(day: string, time: string): string | null {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(time).trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3] ?? '0');
  if (hours > 23 || minutes > 59 || seconds > 59) return null;
  const hh = String(hours).padStart(2, '0');
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  return `${day}T${hh}:${mm}:${ss}+05:30`;
}

export function summarizeAttendanceDays(days: { status: DayStatus; otMinutes: number }[]): {
  presentDays: number; halfDays: number; absentDays: number; lopLeaveDays: number;
  paidLeaveDays: number; weeklyOffDays: number; holidayDays: number; onDutyDays: number; otMinutes: number;
} {
  const s = { presentDays: 0, halfDays: 0, absentDays: 0, lopLeaveDays: 0, paidLeaveDays: 0, weeklyOffDays: 0, holidayDays: 0, onDutyDays: 0, otMinutes: 0 };
  for (const d of days) {
    switch (d.status) {
      case 'PRESENT': s.presentDays++; break;
      case 'HALF_DAY': s.halfDays++; break;
      case 'ABSENT': s.absentDays++; break;
      case 'LOP_LEAVE': s.lopLeaveDays++; break;
      case 'PAID_LEAVE': s.paidLeaveDays++; break;
      case 'WEEKLY_OFF': s.weeklyOffDays++; break;
      case 'HOLIDAY': s.holidayDays++; break;
      case 'ON_DUTY': case 'WFH': case 'MATERNITY': s.onDutyDays++; break;
    }
    s.otMinutes += d.otMinutes;
  }
  return s;
}

function getField(rec: Record<string, string>, ...names: string[]): string {
  for (const n of names) {
    const key = Object.keys(rec).find((k) => k.toLowerCase().replace(/[\s_]/g, '') === n.toLowerCase().replace(/[\s_]/g, ''));
    if (key && rec[key] !== undefined && rec[key] !== '') return rec[key]!;
  }
  return '';
}

/**
 * Does this header row carry the LONG format?
 *
 * The names are compared the way the long import compares them - the spaces
 * and the underscores removed - so `employee_code`, `Employee Code` and
 * `EmployeeCode` are one column. A file that carries these three columns is
 * the long format, and keeps behaving exactly as it always has.
 */
export function hasLongHeaders(headers: readonly string[]): boolean {
  const normalised = headers.map((header) => header.trim().toLowerCase().replace(/[\s_]/g, ''));
  return (
    normalised.includes('employeecode') &&
    normalised.includes('date') &&
    normalised.includes('status')
  );
}
