/**
 * The owner's `Employee Master.xlsx` template header format.
 *
 * Exact 22-column header row:
 *   Project | Emp Code | Emp Name | Father name | DOB | DOJ | DOL | Gender |
 *   Present Address | City | State | Permanent Address | City  | State |
 *   Mobile No | Aadhar Card No | Pan No | Bank No | IFSC Code | UAN No |
 *   PF Account No | ESIC N0
 *
 * Pins three aliases this template uses (`Emp Name`, `Bank No`, `Project`) and
 * the duplicate address columns rule: Present Address / first City / first State
 * win, and the second Permanent Address / `City ` / `State` columns are reported
 * as HELPER_COLUMN_IGNORED rather than overwriting the present address.
 */
import { describe, expect, it } from 'vitest';
import { classifyCell } from '../src/workbook.js';
import type { WorkbookCell, WorkbookSheet } from '../src/workbook.js';
import { canonicalFieldFor } from '../src/onboarding/headers.js';
import { parseOnboardingWorkbook } from '../src/onboarding/parse.js';

const MASTER_HEADERS = [
  'Project', 'Emp Code', 'Emp Name', 'Father name', 'DOB', 'DOJ', 'DOL', 'Gender',
  'Present Address', 'City', 'State', 'Permanent Address', 'City ', 'State',
  'Mobile No', 'Aadhar Card No', 'Pan No', 'Bank No', 'IFSC Code', 'UAN No', 'PF Account No', 'ESIC N0',
];

describe('Employee Master.xlsx template header format', () => {
  it('maps Emp Name, Bank No and Project to canonical fields', () => {
    expect(canonicalFieldFor('Emp Name')).toBe('fullName');
    expect(canonicalFieldFor('Bank No')).toBe('bankAccountNumber');
    expect(canonicalFieldFor('Project')).toBe('entityRaw');
  });

  it('parses the exact 22-column master header into clean employee rows with present address winning', () => {
    const rawHeader = [...MASTER_HEADERS];
    const rawData: unknown[] = [
      'Bengaluru Plant', 'EMP001', 'Aarav Sample', 'Rohan Sample',
      new Date(Date.UTC(1992, 4, 12)), new Date(Date.UTC(2022, 2, 15)), null, 'M',
      'Flat 101, Peenya', 'Bengaluru', 'Karnataka',
      '99 Other Street, Indiranagar', 'Ignored City', 'Ignored State',
      '9822000001', null, 'QZKAA3101R', '66010000001', 'HDFC0000001',
      '992000000001', 'PF841001', '5400100001',
    ];
    const sheet: WorkbookSheet = {
      name: 'Employee Master',
      rows: [rawHeader, rawData].map((r) => r.map((v) => classifyCell(v))) as WorkbookCell[][],
    };

    const parsed = parseOnboardingWorkbook([sheet]);
    const s = parsed.sheets[0]!;
    expect(s.kind).toBe('EMPLOYEE');
    expect(s.headerRow).toBe(1);
    expect(s.rows).toHaveLength(1);

    const r = s.rows[0]!;
    expect(r.employeeCode).toBe('EMP001');
    expect(r.fullName).toBe('Aarav Sample');
    expect(r.entityRaw).toBe('Bengaluru Plant');
    expect(r.bankAccountNumber).toBe('66010000001');
    expect(r.dateOfBirth).toBe('1992-05-12');
    expect(r.dateOfJoining).toBe('2022-03-15');
    expect(r.gender).toBe('MALE');
    expect(r.city).toBe('Bengaluru');
    expect(r.state).toBe('Karnataka');
    expect(r.addressLines.join(' ')).toContain('Peenya');
    expect(r.addressLines.join(' ')).not.toContain('Indiranagar');
    expect(r.issues).toHaveLength(0);

    const helperCols = s.issues
      .filter((i) => i.code === 'HELPER_COLUMN_IGNORED')
      .map((i) => i.column)
      .sort((a, b) => (a ?? 0) - (b ?? 0));
    expect(helperCols).toEqual([12, 13, 14]);
    expect(s.issues.filter((i) => i.code === 'UNMAPPED_COLUMN_WITH_DATA')).toHaveLength(0);
  });
});
