import { describe, expect, it } from 'vitest';
import { parseCsv } from '../../../../packages/importers/src/csv.js';
import { importGreytHR, importKeka, importExcel } from '../../../../packages/importers/src/index.js';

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
