/**
 * Leave upload - the plan, no database.
 *
 * These tests pin the decisions the upload makes before a single row is
 * written: who a row matches, which day clashes, how much of a balance is
 * spent and how much becomes LWP, and that no error message ever repeats a
 * name, a code or a reason from the file.
 */
import { describe, expect, it } from 'vitest';
import { lopWeight, type DayStatus } from '@hrms/payroll-engine';
import {
  attendanceKey,
  attendanceStatusFor,
  distributeWeights,
  ledgerKey,
  lopWeightFor,
  mapRecordToFields,
  matchUploadEmployee,
  normaliseEmployeeName,
  parseDaysToHundredths,
  parseLeaveUploadRows,
  planLeaveUpload,
  quantiseToHalfDayDown,
  uploadDebitKey,
  type PlanLeaveUploadInput,
  type UploadEmployee,
  type UploadLeaveType,
} from '../../src/leave/leave-upload.js';

const EMPLOYEES: UploadEmployee[] = [
  { id: 'emp-1', employeeCode: 'EMP-001', fullName: 'Ravi Kumar', dateOfJoining: '2020-01-01' },
  { id: 'emp-2', employeeCode: 'EMP-002', fullName: 'Priya Sharma', dateOfJoining: '2021-06-15' },
  { id: 'emp-3', employeeCode: 'EMP-003', fullName: 'Amit Patel', dateOfJoining: null },
  { id: 'emp-4', employeeCode: 'EMP-004', fullName: 'Ravi Kumar', dateOfJoining: '2020-01-01' },
  { id: 'emp-5', employeeCode: 'EMP-005', fullName: 'Sneha Iyer', dateOfJoining: '2019-03-01' },
];

const LEAVE_TYPES: UploadLeaveType[] = [{ id: 'lt-pl', code: 'PL', name: 'Paid Leave' }];

function planRows(
  records: Record<string, unknown>[],
  overrides: Partial<PlanLeaveUploadInput> = {},
) {
  return planLeaveUpload({
    rows: parseLeaveUploadRows(records),
    employees: EMPLOYEES,
    leaveTypes: LEAVE_TYPES,
    defaultLeaveType: { code: 'PL', id: null },
    balances: new Map(),
    existingAttendance: new Map(),
    appliedUploadDebits: new Set(),
    lockedPeriods: [],
    confirmations: new Map(),
    ...overrides,
  });
}

describe('days are hundredths', () => {
  it('reads decimal strings exactly - no float drift', () => {
    expect(parseDaysToHundredths('2.5')).toBe(250);
    expect(parseDaysToHundredths('1.25')).toBe(125);
    expect(parseDaysToHundredths('0.1')).toBe(10);
    expect(parseDaysToHundredths(0.1 + 0.2)).toBe(30);
    expect(parseDaysToHundredths(' 3 ')).toBe(300);
    expect(parseDaysToHundredths('abc')).toBeNull();
    expect(parseDaysToHundredths('')).toBeNull();
    expect(parseDaysToHundredths('-0.5')).toBe(-50);
  });

  it('floors to a whole half day for the LOP-parity rule', () => {
    expect(quantiseToHalfDayDown(125)).toBe(100);
    expect(quantiseToHalfDayDown(150)).toBe(150);
    expect(quantiseToHalfDayDown(175)).toBe(150);
    expect(quantiseToHalfDayDown(0)).toBe(0);
  });
});

describe('headers', () => {
  it('maps the documented spellings, specific ones first', () => {
    const fields = mapRecordToFields({
      'Emp Code': 'E-1',
      'Employee Name': 'X',
      'Joining Date': '2020-01-01',
      'From Date': '2026-01-01',
      'To Date': '2026-01-02',
      'Leave Days': 2,
      'Half-Day': 'N',
      Remarks: 'r',
      'Leave Type': 'PL',
      'Leave Type Id': 'lt-pl',
    });
    expect(fields.employeeCode).toBe('E-1');
    expect(fields.employeeName).toBe('X');
    expect(fields.dateOfJoining).toBe('2020-01-01');
    expect(fields.from).toBe('2026-01-01');
    expect(fields.to).toBe('2026-01-02');
    expect(fields.days).toBe(2);
    expect(fields.halfDay).toBe('N');
    expect(fields.reason).toBe('r');
    expect(fields.leaveType).toBe('PL');
    expect(fields.leaveTypeId).toBe('lt-pl');
  });

  it('prefers Emp Code over a bare Code column', () => {
    const fields = mapRecordToFields({ Code: 'BARE', 'Emp Code': 'SPECIFIC' });
    expect(fields.employeeCode).toBe('SPECIFIC');
  });

  it('normalises a name for comparison but keeps it readable', () => {
    expect(normaliseEmployeeName('  Ravi   Kumar-Singh ')).toBe('ravi kumar singh');
    expect(normaliseEmployeeName('RAVI KUMAR SINGH')).toBe('ravi kumar singh');
  });
});

describe('employee matching', () => {
  it('an exact code wins over everything else', () => {
    const match = matchUploadEmployee(
      { employeeCode: 'EMP-001', employeeName: 'Totally Different', dateOfJoining: '1999-01-01' },
      EMPLOYEES,
    );
    expect(match.outcome).toBe('READY');
    expect(match.method).toBe('CODE');
    expect(match.employeeId).toBe('emp-1');
  });

  it('a code is read case-insensitively', () => {
    expect(matchUploadEmployee({ employeeCode: 'emp-002' }, EMPLOYEES).employeeId).toBe('emp-2');
  });

  it('a code that matches nobody never falls back to a name - it may only suggest', () => {
    const match = matchUploadEmployee(
      { employeeCode: 'EMP-999', employeeName: 'Priya Sharma', dateOfJoining: '2021-06-15' },
      EMPLOYEES,
    );
    expect(match.outcome).toBe('NEEDS_DECISION');
    expect(match.reason).toBe('CODE_NOT_FOUND');
    expect(match.employeeId).toBeNull();
    expect(match.suggestedEmployeeId).toBe('emp-2');
    expect(match.suggestedMethod).toBe('NAME_DOJ_SUGGESTION');
  });

  it('exact name + joining date is READY when exactly one employee has both', () => {
    const match = matchUploadEmployee(
      { employeeName: 'Priya Sharma', dateOfJoining: '2021-06-15' },
      EMPLOYEES,
    );
    expect(match.outcome).toBe('READY');
    expect(match.method).toBe('NAME_AND_DOJ');
    expect(match.employeeId).toBe('emp-2');
  });

  it('two employees with the same name and joining date are AMBIGUOUS - never the first', () => {
    const match = matchUploadEmployee(
      { employeeName: 'Ravi Kumar', dateOfJoining: '2020-01-01' },
      EMPLOYEES,
    );
    expect(match.outcome).toBe('NEEDS_DECISION');
    expect(match.reason).toBe('AMBIGUOUS_NAME_DOJ');
    expect(match.employeeId).toBeNull();
    expect(match.candidates).toBe(2);
  });

  it('a unique fuzzy best is a suggestion needing confirmation', () => {
    const match = matchUploadEmployee({ employeeName: 'Prya Sharma' }, EMPLOYEES);
    expect(match.outcome).toBe('NEEDS_DECISION');
    expect(match.reason).toBe('FUZZY_CONFIRM_REQUIRED');
    expect(match.suggestedEmployeeId).toBe('emp-2');
    expect(match.suggestedMethod).toBe('FUZZY');
  });

  it('a fuzzy tie suggests nobody', () => {
    const match = matchUploadEmployee({ employeeName: 'Ravi Kumr' }, EMPLOYEES);
    expect(match.outcome).toBe('NEEDS_DECISION');
    expect(match.reason).toBe('AMBIGUOUS_FUZZY');
    expect(match.suggestedEmployeeId).toBeNull();
    expect(match.candidates).toBe(2);
  });

  it('no identity at all is an error', () => {
    const match = matchUploadEmployee({}, EMPLOYEES);
    expect(match.outcome).toBe('ERROR');
    expect(match.reason).toBe('EMPLOYEE_IDENTITY_REQUIRED');
  });

  it('is deterministic - the same row matches the same way every time', () => {
    const row = { employeeName: 'Prya Sharma' };
    const first = matchUploadEmployee(row, EMPLOYEES);
    for (let index = 0; index < 5; index += 1) {
      expect(matchUploadEmployee(row, EMPLOYEES)).toEqual(first);
    }
  });
});

describe('LOP weights match the payroll engine', () => {
  const statuses: DayStatus[] = [
    'PRESENT',
    'HALF_DAY',
    'ABSENT',
    'WEEKLY_OFF',
    'HOLIDAY',
    'PAID_LEAVE',
    'LOP_LEAVE',
    'ON_DUTY',
    'WFH',
    'MATERNITY',
  ];

  it('lopWeightFor equals the engine lopWeight for every status', () => {
    for (const status of statuses) {
      expect(lopWeightFor(status), status).toBe(Number(lopWeight(status).toString()));
    }
  });

  it('chooses the attendance status whose LOP is exactly the unpaid part', () => {
    expect(attendanceStatusFor(100, 100)).toBe('PAID_LEAVE');
    expect(attendanceStatusFor(100, 50)).toBe('HALF_DAY');
    expect(attendanceStatusFor(100, 0)).toBe('LOP_LEAVE');
    expect(attendanceStatusFor(50, 50)).toBe('PAID_LEAVE');
    expect(attendanceStatusFor(50, 0)).toBe('HALF_DAY');
    for (const [weight, paid] of [[100, 100], [100, 50], [100, 0], [50, 50], [50, 0]] as const) {
      const status = attendanceStatusFor(weight, paid);
      expect(lopWeightFor(status)).toBe((weight - paid) / 100);
    }
  });
});

describe('planning a file', () => {
  it('spreads days over the dates in order', () => {
    expect(distributeWeights(['2026-01-01', '2026-01-02', '2026-01-03'], 250, false)).toEqual([
      { date: '2026-01-01', weightHundredths: 100 },
      { date: '2026-01-02', weightHundredths: 100 },
      { date: '2026-01-03', weightHundredths: 50 },
    ]);
  });

  it('balance 1.5, row 2.5 -> paid 1.5, LWP 1.0, balance never negative', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-02-02', To: '2026-02-04', Days: 2.5 }],
      { balances: new Map([[ledgerKey('emp-1', 'lt-pl'), 1.5]]) },
    );
    const row = plan.rows[0]!;
    expect(row.outcome).toBe('READY');
    expect(row.paidFromBalanceDays).toBe(1.5);
    expect(row.lwpDays).toBe(1);
    expect(row.balanceBefore).toBe(1.5);
    expect(row.balanceAfter).toBe(0);
    expect(row.payableDaysEffect.lopDaysAdded).toBe(1);
    expect(row.payableDaysEffect.netChangeInPayableDaysUnderFixedDivisor30).toBe(-1);
    expect(row.dates.map((date) => date.paidHundredths)).toEqual([100, 50, 0]);
    expect(row.dates.map((date) => date.lwpHundredths)).toEqual([0, 50, 50]);
    expect(row.dates.map((date) => date.attendanceStatus)).toEqual(['PAID_LEAVE', 'HALF_DAY', 'HALF_DAY']);
    expect(plan.employeeRollup[0]!.balanceAfter).toBe(0);
    expect(plan.totals.lwpDays).toBe(1);
  });

  it('with no balance every day is LWP - the ledger never goes negative', () => {
    const plan = planRows([{ 'Emp Code': 'EMP-001', From: '2026-02-02', To: '2026-02-03' }]);
    const row = plan.rows[0]!;
    expect(row.paidFromBalanceDays).toBe(0);
    expect(row.lwpDays).toBe(2);
    expect(row.balanceAfter).toBe(0);
    expect(row.dates.map((date) => date.attendanceStatus)).toEqual(['LOP_LEAVE', 'LOP_LEAVE']);
  });

  it('a quarter-day balance is floored to a half day - the parity rule, stated', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-02-02', To: '2026-02-02' }],
      { balances: new Map([[ledgerKey('emp-1', 'lt-pl'), 1.25]]) },
    );
    const row = plan.rows[0]!;
    expect(row.paidFromBalanceDays).toBe(1);
    expect(row.lwpDays).toBe(0);
    expect(row.balanceAfter).toBe(0.25);
  });

  it('two rows for the same employee and type share one running balance', () => {
    const plan = planRows(
      [
        { 'Emp Code': 'EMP-001', From: '2026-03-02', To: '2026-03-02' },
        { 'Emp Code': 'EMP-001', From: '2026-03-03', To: '2026-03-03' },
      ],
      { balances: new Map([[ledgerKey('emp-1', 'lt-pl'), 1.5]]) },
    );
    expect(plan.rows[0]!.paidFromBalanceDays).toBe(1);
    expect(plan.rows[1]!.paidFromBalanceDays).toBe(0.5);
    expect(plan.rows[1]!.lwpDays).toBe(0.5);
    expect(plan.employeeRollup).toHaveLength(1);
    expect(plan.employeeRollup[0]!.balanceAfter).toBe(0);
  });

  it('an existing PRESENT day is a clash: reported, never overwritten, never debited', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-04-01', To: '2026-04-02' }],
      {
        balances: new Map([[ledgerKey('emp-1', 'lt-pl'), 2]]),
        existingAttendance: new Map([
          [attendanceKey('emp-1', '2026-04-01'), { status: 'PRESENT', locked: false }],
        ]),
      },
    );
    const row = plan.rows[0]!;
    expect(row.clashDays).toBe(1);
    expect(row.paidFromBalanceDays).toBe(1);
    expect(row.dates[0]!.action).toBe('CLASH');
    expect(row.dates[0]!.existingStatus).toBe('PRESENT');
    expect(row.dates[1]!.action).toBe('WRITE');
  });

  it('a locked day is a clash named LOCKED', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-04-01', To: '2026-04-01' }],
      {
        existingAttendance: new Map([
          [attendanceKey('emp-1', '2026-04-01'), { status: 'PRESENT', locked: true }],
        ]),
      },
    );
    expect(plan.rows[0]!.dates[0]!.action).toBe('CLASH');
    expect(plan.rows[0]!.dates[0]!.existingStatus).toBe('LOCKED');
  });

  it('a date already debited by an earlier upload is ALREADY_APPLIED - no second debit', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-04-01', To: '2026-04-02' }],
      {
        balances: new Map([[ledgerKey('emp-1', 'lt-pl'), 2]]),
        appliedUploadDebits: new Set([uploadDebitKey('emp-1', 'lt-pl', '2026-04-01')]),
      },
    );
    const row = plan.rows[0]!;
    expect(row.alreadyAppliedDays).toBe(1);
    expect(row.dates[0]!.action).toBe('ALREADY_APPLIED');
    expect(row.paidFromBalanceDays).toBe(1);
    expect(row.balanceAfter).toBe(1);
  });

  it('a date in a locked payroll period refuses the row', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-05-04', To: '2026-05-05' }],
      { lockedPeriods: [{ from: '2026-05-01', to: '2026-05-31' }] },
    );
    const row = plan.rows[0]!;
    expect(row.outcome).toBe('ERROR');
    expect(row.issues.some((issue) => issue.code === 'PERIOD_LOCKED')).toBe(true);
  });

  it('a half day debits 0.5 and costs no LOP when paid', () => {
    const plan = planRows(
      [{ 'Emp Code': 'EMP-001', From: '2026-06-01', 'Half Day': 'Y' }],
      { balances: new Map([[ledgerKey('emp-1', 'lt-pl'), 1]]) },
    );
    const row = plan.rows[0]!;
    expect(row.daysRequested).toBe(0.5);
    expect(row.paidFromBalanceDays).toBe(0.5);
    expect(row.lwpDays).toBe(0);
    expect(row.attendancePaidLeaveRows).toBe(1);
    expect(row.paidLeaveLedgerDays).toBe(0.5);
    expect(row.dates[0]!.attendanceStatus).toBe('PAID_LEAVE');
    expect(row.payableDaysEffect.lopDaysAdded).toBe(0);
  });

  it('an unpaid half day is HALF_DAY: 0.5 LOP, no debit', () => {
    const plan = planRows([{ 'Emp Code': 'EMP-001', From: '2026-06-01', 'Half Day': 'Y' }]);
    const row = plan.rows[0]!;
    expect(row.paidFromBalanceDays).toBe(0);
    expect(row.lwpDays).toBe(0.5);
    expect(row.dates[0]!.attendanceStatus).toBe('HALF_DAY');
    expect(row.payableDaysEffect.lopDaysAdded).toBe(0.5);
  });

  it('a fuzzy row posts only after a human confirmation', () => {
    const records = [{ 'Employee Name': 'Prya Sharma', From: '2026-07-01', To: '2026-07-01' }];
    const unconfirmed = planRows(records, {
      balances: new Map([[ledgerKey('emp-2', 'lt-pl'), 1]]),
    });
    expect(unconfirmed.rows[0]!.outcome).toBe('NEEDS_DECISION');
    expect(unconfirmed.rows[0]!.readyToPost).toBe(false);
    expect(unconfirmed.rows[0]!.paidFromBalanceDays).toBe(0);

    const confirmed = planRows(records, {
      balances: new Map([[ledgerKey('emp-2', 'lt-pl'), 1]]),
      confirmations: new Map([[1, 'emp-2']]),
    });
    expect(confirmed.rows[0]!.readyToPost).toBe(true);
    expect(confirmed.rows[0]!.confirmedByHuman).toBe(true);
    expect(confirmed.rows[0]!.employeeId).toBe('emp-2');
    expect(confirmed.rows[0]!.paidFromBalanceDays).toBe(1);
  });

  it('a confirmation naming an employee of another tenant confirms nothing', () => {
    const plan = planRows(
      [{ 'Employee Name': 'Prya Sharma', From: '2026-07-01', To: '2026-07-01' }],
      { confirmations: new Map([[1, 'not-an-employee-of-this-tenant']]) },
    );
    expect(plan.rows[0]!.readyToPost).toBe(false);
    expect(plan.rows[0]!.issues.some((issue) => issue.code === 'CONFIRMATION_UNKNOWN_EMPLOYEE')).toBe(true);
  });
});

describe('no error message repeats what the file said', () => {
  it('a sentinel name, code and reason never appear in an issue', () => {
    const records = [
      {
        'Emp Code': 'SECRET_CODE_999',
        'Employee Name': 'SECRET_MARKER_999',
        From: 'not-a-date',
        To: '2026-01-02',
        Reason: 'SECRET_REASON_999',
      },
      {
        'Emp Code': 'SECRET_CODE_999',
        'Employee Name': 'SECRET_MARKER_999',
        From: '03/04/2026',
      },
    ];
    const parsed = parseLeaveUploadRows(records);
    const plan = planLeaveUpload({
      rows: parsed,
      employees: EMPLOYEES,
      leaveTypes: LEAVE_TYPES,
      defaultLeaveType: { code: 'PL', id: null },
      balances: new Map(),
      existingAttendance: new Map(),
      appliedUploadDebits: new Set(),
      lockedPeriods: [],
      confirmations: new Map(),
    });
    const messages = [...parsed.flatMap((row) => row.issues), ...plan.issues]
      .map((issue) => issue.message)
      .join('\n');
    expect(messages.length).toBeGreaterThan(0);
    for (const sentinel of ['SECRET_MARKER_999', 'SECRET_CODE_999', 'SECRET_REASON_999']) {
      expect(messages).not.toContain(sentinel);
    }
  });

  it('an ambiguous date is refused, never guessed', () => {
    const rows = parseLeaveUploadRows([{ 'Emp Code': 'EMP-001', From: '03/04/2026' }]);
    expect(rows[0]!.issues.some((issue) => issue.code === 'DATE_AMBIGUOUS')).toBe(true);
    expect(rows[0]!.dates).toHaveLength(0);
  });

  it('a half day whose Days cell disagrees is a conflict, not a guess', () => {
    const rows = parseLeaveUploadRows([
      { 'Emp Code': 'EMP-001', From: '2026-06-01', 'Half Day': 'Y', Days: 1 },
    ]);
    expect(rows[0]!.issues.some((issue) => issue.code === 'HALF_DAY_DAYS_CONFLICT')).toBe(true);
  });

  it('days that do not fit the dates are refused - never inflated', () => {
    const rows = parseLeaveUploadRows([
      { 'Emp Code': 'EMP-001', From: '2026-06-01', To: '2026-06-01', Days: 2 },
    ]);
    expect(rows[0]!.issues.some((issue) => issue.code === 'DAYS_EXCEED_DATES')).toBe(true);
  });

  it('a runaway span is refused', () => {
    const rows = parseLeaveUploadRows([
      { 'Emp Code': 'EMP-001', From: '2026-01-01', To: '2026-03-10' },
    ]);
    expect(rows[0]!.issues.some((issue) => issue.code === 'SPAN_TOO_LONG')).toBe(true);
  });
});
