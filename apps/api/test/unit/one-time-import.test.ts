import { describe, expect, it } from 'vitest';
import { classifyCell, type WorkbookSheet } from '@hrms/importers';
import { parseOneTimeSheet } from '../../src/payroll/one-time-import.js';

function sheet(rows: unknown[][]): WorkbookSheet {
  return {
    name: 'OneTime',
    rows: rows.map((r) => r.map((v) => classifyCell(v))),
  };
}

describe('parseOneTimeSheet', () => {
  it('parses wide one-time columns with exact paise, omits blanks and deduplicates synonyms', () => {
    const res = parseOneTimeSheet(
      sheet([
        ['Emp Code', 'Incentive', 'Travel Reim', 'Travel Reimbursement', 'Advance'],
        ['E1', '1500.50', null, '250.25', ''],
        ['E2', null, '', '', '100'],
        ['E3', '', null, null, ''],
      ]),
    );
    expect(res.kind).toBe('WIDE');
    expect(res.headerRow).toBe(1);
    expect(res.items).toHaveLength(2); // sparse E3 skipped and counted
    expect(res.skippedBlankRows).toBe(1);

    const r1 = res.items[0]!;
    expect(r1.items.map((i) => [i.code, i.amountPaisa])).toEqual([
      ['INCENTIVE', '150050'],
      ['TRAVEL_REIMBURSEMENT', '25025'],
    ]);
    expect(r1.items.every((i) => i.kind === 'EARNING' && i.wageCharacter !== null)).toBe(true);

    const r2 = res.items[1]!;
    expect(r2.items).toHaveLength(1);
    expect(r2.items[0]).toMatchObject({ code: 'ADVANCE', kind: 'DEDUCTION', amountPaisa: '10000', wageCharacter: null });
  });

  it('rejects negative or non-numeric amounts without ever coercing to zero and never quoting a secret value in messages', () => {
    const sentinel = 'SECRET_MARKER_999';
    const res = parseOneTimeSheet(
      sheet([
        ['Employee Code', 'Incentive'],
        [sentinel, '-500'], // negative amount -> AMOUNT_INVALID, message never contains sentinel
        ['E2', 'abc'],      // non-numeric -> AMOUNT_INVALID
      ]),
    );
    expect(res.items).toHaveLength(2);
    expect(res.items[0]!.errors.some((e) => e.code === 'AMOUNT_INVALID')).toBe(true);
    expect(res.items[0]!.items).toHaveLength(0);
    const messages = res.items.flatMap((i) => i.errors.map((e) => e.message)).join(' ');
    expect(messages).not.toContain(sentinel);
  });

  it('parses a long entry sheet with kind, wage character and remark validation', () => {
    const res = parseOneTimeSheet(
      sheet([
        ['Employee Code', 'Entry Code', 'Kind', 'Amount', 'Wage Character', 'Remark'],
        ['E1', 'FESTIVAL_BONUS', 'EARNING', '2500', 'STATUTORY_BONUS', 'Diwali bonus'],
        ['E2', 'loan recovery', 'DEDUCTION', 300, 'IGNORED_FOR_DED', 'Advance recovery'],
        ['E3', 'bad kind', 'MAYBE', '100', '', ''],
      ]),
      { defaultWageCharacter: 'SPECIAL_ALLOWANCE' },
    );
    expect(res.kind).toBe('LONG');
    expect(res.items).toHaveLength(3);
    expect(res.items[0]!.errors).toHaveLength(0);
    expect(res.items[0]!.items[0]).toMatchObject({
      code: 'FESTIVAL_BONUS',
      amountPaisa: '250000',
      wageCharacter: 'STATUTORY_BONUS',
      note: 'Diwali bonus',
    });
    // Wage character governs earnings only: a DEDUCTION row stores null wageCharacter
    // and a non-wage value in its wage-character cell is ignored, never stored.
    expect(res.items[1]!.errors).toHaveLength(0);
    expect(res.items[1]!.items[0]).toMatchObject({ kind: 'DEDUCTION', amountPaisa: '30000', wageCharacter: null });
    expect(res.items[2]!.errors.some((e) => e.code === 'KIND_INVALID')).toBe(true);
  });
});
