import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  buildBankFile,
  formatRupees,
  maskAccountNumber,
  type BankFileInput,
  type BankFileLine,
} from '../../src/bank/index.js';
import {
  assertBatchTransition,
  assertLineTransition,
  batchStatusAfterLineUpdate,
  canTransitionBatch,
  canTransitionLine,
  DisbursementTransitionError,
} from '../../src/bank/disbursement-state.js';

const BATCH_ID = '11111111-1111-4111-8111-111111111111';

const LINES: BankFileLine[] = [
  {
    lineId: 'line-b',
    employeeCode: 'EMP002',
    beneficiaryName: 'Ravi Kumar',
    accountNumber: '987654321098',
    ifsc: 'ICIC0001234',
    amountPaisa: 50_050n,
    narration: 'SALARY-EMP002',
  },
  {
    lineId: 'line-a',
    employeeCode: 'EMP001',
    beneficiaryName: 'Asha Devi',
    accountNumber: '123456789012',
    ifsc: 'HDFC0001234',
    amountPaisa: 2_400_000n,
    narration: 'SALARY-EMP001',
  },
];

const INPUT: BankFileInput = {
  batchId: BATCH_ID,
  valueDate: '2026-04-30',
  companyName: 'Acme HR Pvt Ltd',
  debitAccount: '50100123456789',
  lines: LINES,
};

// 2,400,000 + 50,050 paise = 2,450,050 paise = ₹24,500.50
const TOTAL_RUPEES = '24500.50';

describe('money formatting', () => {
  it('formats paise exactly, never through a float', () => {
    expect(formatRupees(0n)).toBe('0.00');
    expect(formatRupees(5n)).toBe('0.05');
    expect(formatRupees(100n)).toBe('1.00');
    expect(formatRupees(2_450_050n)).toBe('24500.50');
    expect(formatRupees(-125n)).toBe('-1.25');
  });
});

describe('account masking', () => {
  it('keeps only the last four digits', () => {
    expect(maskAccountNumber('123456789012')).toBe('XXXXXXXX9012');
    expect(maskAccountNumber('1234')).toBe('XXXX');
    expect(maskAccountNumber('12')).toBe('XX');
    expect(maskAccountNumber('')).toBe('');
  });
});

describe('bank file builders', () => {
  it('HDFC fixed width: exact bytes', () => {
    const built = buildBankFile('HDFC', INPUT);
    const expected =
      [
        'H' +
          '20260430' +
          '50100123456789'.padEnd(20) +
          'Acme HR Pvt Ltd'.padEnd(40) +
          '2'.padStart(6, '0') +
          TOTAL_RUPEES.padStart(15, '0'),
        'D' +
          '123456789012'.padEnd(20) +
          'HDFC0001234'.padEnd(11) +
          '24000.00'.padStart(15, '0') +
          'Asha Devi'.padEnd(40) +
          'SALARY-EMP001'.padEnd(30) +
          'EMP001'.padEnd(12),
        'D' +
          '987654321098'.padEnd(20) +
          'ICIC0001234'.padEnd(11) +
          '500.50'.padStart(15, '0') +
          'Ravi Kumar'.padEnd(40) +
          'SALARY-EMP002'.padEnd(30) +
          'EMP002'.padEnd(12),
        'T' + '2'.padStart(6, '0') + TOTAL_RUPEES.padStart(15, '0'),
      ].join('\n') + '\n';

    expect(built.content).toBe(expected);
    expect(built.lineCount).toBe(2);
    expect(built.controlTotalPaisa).toBe(2_450_050n);
    expect(built.fileHash).toBe(createHash('sha256').update(expected, 'utf8').digest('hex'));
  });

  it('ICICI CSV: exact bytes', () => {
    const built = buildBankFile('ICICI', INPUT);
    const expected =
      [
        'S.No,Beneficiary Name,Beneficiary Account Number,IFSC Code,Amount (INR),Payment Mode,Narration,Value Date',
        '1,Asha Devi,123456789012,HDFC0001234,24000.00,NEFT,SALARY-EMP001,30/04/2026',
        '2,Ravi Kumar,987654321098,ICIC0001234,500.50,NEFT,SALARY-EMP002,30/04/2026',
      ].join('\n') + '\n';

    expect(built.content).toBe(expected);
    expect(built.controlTotalPaisa).toBe(2_450_050n);
    expect(built.fileHash).toBe(createHash('sha256').update(expected, 'utf8').digest('hex'));
  });

  it('SBI fixed width: exact bytes (different widths from HDFC)', () => {
    const built = buildBankFile('SBI', INPUT);
    const expected =
      [
        'H' +
          '20260430' +
          '50100123456789'.padEnd(18) +
          'Acme HR Pvt Ltd'.padEnd(35) +
          '2'.padStart(6, '0') +
          TOTAL_RUPEES.padStart(16, '0'),
        'D' +
          '1'.padStart(6, '0') +
          '123456789012'.padEnd(18) +
          'HDFC0001234'.padEnd(11) +
          '24000.00'.padStart(16, '0') +
          'Asha Devi'.padEnd(35) +
          'SALARY-EMP001'.padEnd(25),
        'D' +
          '2'.padStart(6, '0') +
          '987654321098'.padEnd(18) +
          'ICIC0001234'.padEnd(11) +
          '500.50'.padStart(16, '0') +
          'Ravi Kumar'.padEnd(35) +
          'SALARY-EMP002'.padEnd(25),
        'T' + '2'.padStart(6, '0') + TOTAL_RUPEES.padStart(16, '0'),
      ].join('\n') + '\n';

    expect(built.content).toBe(expected);
    expect(built.controlTotalPaisa).toBe(2_450_050n);
  });

  it('AXIS pipe-delimited: exact bytes', () => {
    const built = buildBankFile('AXIS', INPUT);
    const expected =
      [
        'ACCOUNT|IFSC|BENEFICIARY|AMOUNT|NARRATION|EMPLOYEE_CODE',
        '123456789012|HDFC0001234|Asha Devi|24000.00|SALARY-EMP001|EMP001',
        '987654321098|ICIC0001234|Ravi Kumar|500.50|SALARY-EMP002|EMP002',
      ].join('\n') + '\n';

    expect(built.content).toBe(expected);
  });

  it('generic CSV: exact bytes, batch id included', () => {
    const built = buildBankFile('CSV', INPUT);
    const expected =
      [
        'employee_code,beneficiary_name,account_number,ifsc,amount_paisa,amount_rupees,narration,batch_id',
        `EMP001,Asha Devi,123456789012,HDFC0001234,2400000,24000.00,SALARY-EMP001,${BATCH_ID}`,
        `EMP002,Ravi Kumar,987654321098,ICIC0001234,50050,500.50,SALARY-EMP002,${BATCH_ID}`,
      ].join('\n') + '\n';

    expect(built.content).toBe(expected);
  });

  it('is order-independent: input order does not change the bytes', () => {
    const forward = buildBankFile('HDFC', INPUT);
    const reversed = buildBankFile('HDFC', { ...INPUT, lines: [...LINES].reverse() });
    expect(reversed.content).toBe(forward.content);
    expect(reversed.fileHash).toBe(forward.fileHash);
  });

  it('every format produces a distinct layout for the same batch', () => {
    const formats = ['HDFC', 'ICICI', 'SBI', 'AXIS', 'CSV'] as const;
    const contents = formats.map((format) => buildBankFile(format, INPUT).content);
    expect(new Set(contents).size).toBe(formats.length);
    for (const content of contents) {
      expect(content).toContain('123456789012');
      expect(content).toContain('987654321098');
    }
  });

  it('control total equals the sum of the lines', () => {
    const built = buildBankFile('CSV', INPUT);
    const sum = LINES.reduce((total, line) => total + line.amountPaisa, 0n);
    expect(built.controlTotalPaisa).toBe(sum);
  });
});

describe('disbursement state machine', () => {
  it('allows the real path: GENERATED → SENT → CONFIRMED', () => {
    expect(canTransitionBatch('GENERATED', 'SENT')).toBe(true);
    expect(canTransitionBatch('SENT', 'CONFIRMED')).toBe(true);
    expect(() => assertBatchTransition('GENERATED', 'SENT')).not.toThrow();
    expect(() => assertBatchTransition('SENT', 'CONFIRMED')).not.toThrow();
  });

  it('rejects skipping SENT (generation is never payment)', () => {
    expect(canTransitionBatch('GENERATED', 'CONFIRMED')).toBe(false);
    expect(() => assertBatchTransition('GENERATED', 'CONFIRMED')).toThrow(
      DisbursementTransitionError,
    );
    expect(() => assertBatchTransition('GENERATED', 'RECONCILED')).toThrow(
      DisbursementTransitionError,
    );
  });

  it('rejects leaving a terminal state and re-sending', () => {
    expect(() => assertBatchTransition('CONFIRMED', 'SENT')).toThrow(DisbursementTransitionError);
    expect(() => assertBatchTransition('CONFIRMED', 'GENERATED')).toThrow(
      DisbursementTransitionError,
    );
    expect(() => assertBatchTransition('RECONCILED', 'CONFIRMED')).toThrow(
      DisbursementTransitionError,
    );
  });

  it('a line is decided once', () => {
    expect(canTransitionLine('PENDING', 'CREDITED')).toBe(true);
    expect(canTransitionLine('PENDING', 'RETURNED')).toBe(true);
    expect(() => assertLineTransition('CREDITED', 'RETURNED')).toThrow(
      DisbursementTransitionError,
    );
    expect(() => assertLineTransition('RETURNED', 'CREDITED')).toThrow(
      DisbursementTransitionError,
    );
    expect(() => assertLineTransition('PENDING', 'PENDING')).toThrow(
      DisbursementTransitionError,
    );
  });

  it('derives the batch status from its lines', () => {
    expect(batchStatusAfterLineUpdate({ pending: 1, credited: 1, returned: 0 })).toBeNull();
    expect(batchStatusAfterLineUpdate({ pending: 0, credited: 2, returned: 0 })).toBe('CONFIRMED');
    expect(batchStatusAfterLineUpdate({ pending: 0, credited: 1, returned: 1 })).toBe('RECONCILED');
    expect(batchStatusAfterLineUpdate({ pending: 0, credited: 0, returned: 1 })).toBe('RECONCILED');
    expect(batchStatusAfterLineUpdate({ pending: 0, credited: 0, returned: 0 })).toBeNull();
  });
});
