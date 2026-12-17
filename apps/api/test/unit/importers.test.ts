import { describe, expect, it } from 'vitest';
import { parseCsv } from '../../../../packages/importers/src/csv.js';
import { importGreytHR, importKeka, importExcel } from '../../../../packages/importers/src/index.js';
import { rupeesToPaiseExact, isPaiseColumn } from '../../../../packages/importers/src/money.js';

describe('importers', () => {
  it('greythr mapping', () => {
    const csv = 'Employee Code,Date,Status,Working Minutes\nE01,2026-01-01,Present,480\n';
    const r = importGreytHR(csv);
    expect(r.employees.length).toBe(1);
    expect(r.attendanceDays.length).toBe(1);
    expect(r.attendanceDays[0]!.status).toBe('PRESENT');
    expect(r.attendanceDays[0]!.workedMinutes).toBe(480);
    expect(r.errors.length).toBe(0);
  });
  it('keka mapping', () => {
    const csv = 'Employee Code,Date,Attendance Status,Total Hours\nE02,2026-01-02,Absent,0\n';
    const r = importKeka(csv);
    expect(r.attendanceDays[0]!.status).toBe('ABSENT');
  });
  it('excel mapping', () => {
    const csv = 'Employee Code,Date,Status,Worked Minutes\nE03,2026-01-03,WFH,300\n';
    const r = importExcel(csv);
    expect(r.attendanceDays[0]!.status).toBe('WFH');
  });
  it('csv quoted fields', () => {
    const rows = parseCsv('a,b\n"1,2",3\n');
    expect(rows[1]![0]).toBe('1,2');
  });
});

describe('money in an imported file', () => {
  it('rupees become paise exactly', () => {
    expect(rupeesToPaiseExact('24000')).toBe('2400000');
    expect(rupeesToPaiseExact('24000.50')).toBe('2400050');
    expect(rupeesToPaiseExact('1,23,456.78')).toBe('12345678');
    expect(rupeesToPaiseExact('0.05')).toBe('5');
    expect(rupeesToPaiseExact('abc')).toBeNull();
    expect(rupeesToPaiseExact('12.345')).toBeNull();
  });

  it('a column whose header says paise holds paise', () => {
    expect(isPaiseColumn('hra_monthly_rent_paisa')).toBe(true);
    expect(isPaiseColumn('section80CPaise')).toBe(true);
    expect(isPaiseColumn('Declared Rent')).toBe(false);
    expect(isPaiseColumn('Previous Employer Income')).toBe(false);
  });

  it('the CTC column is converted exactly', () => {
    const csv = 'Employee Code,Name,CTC\nE10,Ten,180000.75\n';
    const r = importExcel(csv);
    expect(r.salaryVersions[0]!.ctcPaise).toBe('18000075');
    expect(r.errors.length).toBe(0);
  });

  it('a TDS declaration in rupees is converted, and in paise is not', () => {
    const rupees = importExcel(
      'Employee Code,Name,Regime,Declared Rent\nE11,Eleven,OLD,50000\n',
    );
    expect(rupees.tdsDeclarations[0]!.hraMonthlyRentPaise).toBe('5000000');

    const paise = importExcel(
      'Employee Code,Name,Regime,hra_monthly_rent_paisa\nE12,Twelve,OLD,5000000\n',
    );
    expect(paise.tdsDeclarations[0]!.hraMonthlyRentPaise).toBe('5000000');
  });

  it('an amount that is not an amount is refused, not guessed', () => {
    const r = importExcel('Employee Code,Name,Regime,Declared Rent\nE13,Thirteen,OLD,fifty thousand\n');
    expect(r.tdsDeclarations.length).toBe(0);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors[0]!.message).toMatch(/declared rent/i);
  });
});
