// Keka export importer.
//
// Column mapping table:
//   employee_code   <- "Employee Code" | "Employee ID" | "Emp Code"
//   name            <- "Employee Name" | "Name"
//   date_of_joining <- "Date of Joining"
//   date            <- "Date" | "Attendance Date"
//   status          <- "Attendance Status" | "Status"
//   worked_minutes  <- "Total Hours" | "Worked Hours" | "Worked Minutes"
//   ot_minutes      <- "Overtime" | "OT Hours" | "OT Minutes"
//   first_in        <- "First In" | "In Time"
//   last_out        <- "Last Out" | "Out Time"
//   ctc_paise       <- "CTC" (rupees) [optional]
import { parseCsv, toObjects, col } from './csv.js';
import { mapStatus, minutesFromHours } from './status.js';
import type { ImportResult } from './types.js';

export function importKeka(csv: string): ImportResult {
  const rows = parseCsv(csv);
  const { records } = toObjects(rows);
  const employeesMap = new Map<string, any>();
  const salaryVersions: any[] = [];
  const attendanceDays: any[] = [];
  const errors: { row: number; message: string }[] = [];

  records.forEach((rec, idx) => {
    const rowNo = idx + 2;
    const code = col(rec, 'Employee Code', 'Employee ID', 'Emp Code', 'employee_code', 'employee_id', 'code');
    if (!code) { errors.push({ row: rowNo, message: 'missing employee_code' }); return; }
    if (!employeesMap.has(code)) {
      const name = col(rec, 'Employee Name', 'Name', 'employee_name');
      const doj = col(rec, 'Date of Joining', 'date_of_joining', 'doj');
      const emp: any = { employeeCode: code, employee_code: code };
      if (name) emp.name = name;
      if (doj) { emp.dateOfJoining = doj; emp.date_of_joining = doj; }
      employeesMap.set(code, emp);
    }
    const date = col(rec, 'Date', 'Attendance Date', 'date');
    const statusRaw = col(rec, 'Attendance Status', 'Status', 'status');
    if (date && statusRaw) {
      const status = mapStatus(statusRaw);
      if (!status) errors.push({ row: rowNo, message: `unknown status "${statusRaw}"` });
      else {
        const workedRaw = col(rec, 'Total Hours', 'Worked Hours', 'Worked Minutes', 'worked_minutes');
        const otRaw = col(rec, 'Overtime', 'OT Hours', 'OT Minutes', 'ot_minutes');
        const worked = workedRaw.includes(':') || workedRaw.includes('.')
          ? minutesFromHours(workedRaw) : (Number(workedRaw) || 0);
        const ot = otRaw.includes(':') || otRaw.includes('.')
          ? minutesFromHours(otRaw) : (Number(otRaw) || 0);
        const firstIn = col(rec, 'First In', 'In Time', 'first_in') || null;
        const lastOut = col(rec, 'Last Out', 'Out Time', 'last_out') || null;
        attendanceDays.push({
          employeeCode: code, employee_code: code,
          date, day_date: date,
          status,
          workedMinutes: worked, worked_minutes: worked,
          otMinutes: ot, ot_minutes: ot,
          firstIn, first_in: firstIn,
          lastOut, last_out: lastOut,
          // The row of the file this day came from, so an attendance row that
          // matches no employee can be reported by its row.
          row: rowNo,
        });
      }
    }
    const ctc = col(rec, 'CTC', 'ctc', 'ctc_paise');
    if (ctc) {
      const paise = ctc.includes('.') ? String(Math.round(Number(ctc) * 100)) : ctc;
      const vf = col(rec, 'Effective From', 'Valid From', 'valid_from') || date || '';
      salaryVersions.push({ employeeCode: code, employee_code: code, validFrom: vf, valid_from: vf, ctcPaise: paise, ctc_paise: paise });
    }
  });

  return { employees: [...employeesMap.values()], salaryVersions, attendanceDays, bankAccounts: [], tdsDeclarations: [], errors };
}
