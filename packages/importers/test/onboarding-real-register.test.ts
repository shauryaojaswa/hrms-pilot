/**
 * THE OWNER'S REAL REGISTER, read where it lives.
 *
 * This test runs ONLY when REAL_DATA_DIR is set (default
 * `%USERPROFILE%\Downloads`) and the register is there. It never copies the
 * file into the repository, never prints a cell, and asserts AGGREGATES only -
 * counts, kinds, shapes - so nothing from the file can travel into a log or a
 * report.
 *
 * The expected totals are the ones the owner's brief records for
 * `Eligibility Registers.xlsx`: seven employee sheets, 311 rows, and 110 rows
 * with no Aadhaar number. A row whose Aadhaar was present but refused (not 12
 * digits) is NOT counted as missing - the brief counts it separately, and the
 * parser reports it as AADHAAR_LENGTH.
 *
 * Why it matters: the parser was written against synthetic sheets. A real
 * register has title rows, helper columns, duplicated identifiers, dates in
 * half a dozen spellings and a `Pass` column. If any of that changes the
 * aggregates, this test says so without ever showing what changed.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readWorkbook } from '../src/workbook.js';
import { parseOnboardingWorkbook } from '../src/onboarding/parse.js';

const dir = process.env.REAL_DATA_DIR ?? join(process.env.USERPROFILE ?? '', 'Downloads');
const register = join(dir, 'Eligibility Registers.xlsx');
const runnable = existsSync(register);

describe.skipIf(!runnable)("the owner's real register", () => {
  it('reads seven employee sheets and 311 rows', async () => {
    const parsed = parseOnboardingWorkbook(await readWorkbook(readFileSync(register)));
    const employeeSheets = parsed.sheets.filter(
      (sheet) => sheet.kind === 'EMPLOYEE' || sheet.kind === 'APPRENTICE',
    );
    expect(employeeSheets).toHaveLength(7);
    expect(employeeSheets.reduce((total, sheet) => total + sheet.rows.length, 0)).toBe(311);

    // 110 rows have no Aadhaar number at all. A row whose number was refused
    // (11 digits, leading zero lost by Excel) is reported separately and is
    // not counted as missing.
    const rows = employeeSheets.flatMap((sheet) => sheet.rows);
    const noAadhaar = rows.filter(
      (row) => !row.aadhaar && !row.issues.some((issue) => issue.code === 'AADHAAR_LENGTH'),
    ).length;
    expect(noAadhaar).toBe(110);

    // A column that looks like a credential is reported and never mapped.
    expect(parsed.sheets.some((sheet) => sheet.columns.some((column) => /pass/i.test(column.header) && column.field === null))).toBe(true);
    expect(parsed.issues.some((issue) => issue.code === 'CREDENTIAL_COLUMN_IGNORED')).toBe(true);

    // The name-only sheet: 15 rows, each with a code, and none with a date of
    // birth, a joining date or a gender. Nothing is invented for them.
    const nameOnly = employeeSheets.find(
      (sheet) =>
        sheet.rows.length === 15 &&
        sheet.rows.every((row) => !row.dateOfBirth && !row.dateOfJoining && !row.gender),
    );
    expect(nameOnly, 'the 15 name-only rows must be recognised as an employee sheet').toBeTruthy();
    expect(nameOnly!.rows.every((row) => Boolean(row.employeeCode))).toBe(true);
    expect(nameOnly!.kind).toBe('EMPLOYEE');
  }, 120_000);
});
