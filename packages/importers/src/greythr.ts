// GreytHR export importer.
//
// Expected CSV columns (header, case-insensitive). Missing columns are tolerated.
//
// Column mapping table:
//   employee_code   <- "Employee Code" | "Emp Code" | "EmployeeCode"
//   name            <- "Employee Name" | "Name"
//   date_of_joining <- "Date of Joining" | "DOJ"
//   date            <- "Date" | "Attendance Date"
//   status          <- "Status" | "Attendance Status"
//   worked_minutes  <- "Working Minutes" | "Worked Minutes" | "Working Hours" (hours -> minutes)
//   ot_minutes      <- "OT Minutes" | "Overtime Minutes" | "OT Hours"
//   first_in        <- "In Time" | "First In" | "Punch In"
//   last_out        <- "Out Time" | "Last Out" | "Punch Out"
//   ctc_paise       <- "CTC" | "Annual CTC" (rupees -> paise) [optional]
import { parseCsv, toObjects, col } from './csv.js';
import { mapStatus, minutesFromHours } from './status.js';
import type { ImportResult } from './types.js';

export function importGreytHR(csv: string): ImportResult {
  const rows = parseCsv(csv);
  const { records } = toObjects(rows);
  const employeesMap = new Map<string, any>();
  const salaryVersions: any[] = [];
  const attendanceDays: any[] = [];
  const errors: { row: number; message: string }[] = [];

  records.forEach((rec, idx) => {
    const rowNo = idx + 2;
    const code = col(rec, 'Employee Code', 'Emp Code', 'EmployeeCode', 'employee_code', 'code');
    if (!code) {
      errors.push({ row: rowNo, message: 'missing employee_code' });
      return;
    }
    if (!employeesMap.has(code)) {
      const name = col(rec, 'Employee Name', 'Name', 'employee_name');
      const doj = col(rec, 'Date of Joining', 'DOJ', 'date_of_joining');
      const emp: any = { employeeCode: code, employee_code: code };
      if (name) emp.name = name;
      if (doj) { emp.dateOfJoining = doj; emp.date_of_joining = doj; }
      employeesMap.set(code, emp);
    }

    const date = col(rec, 'Date', 'Attendance Date', 'date');
    const statusRaw = col(rec, 'Status', 'Attendance Status', 'status');
    if (date && statusRaw) {
      const status = mapStatus(statusRaw);
      if (!status) {
        errors.push({ row: rowNo, message: `unknown status "${statusRaw}"` });
      } else {
        const workedRaw = col(rec, 'Working Minutes', 'Worked Minutes', 'Working Hours', 'worked_minutes');
        const otRaw = col(rec, 'OT Minutes', 'Overtime Minutes', 'OT Hours', 'ot_minutes');
        const worked = workedRaw.includes(':') || workedRaw.includes('.')
          ? minutesFromHours(workedRaw) : (Number(workedRaw) || 0);
        const ot = otRaw.includes(':') || otRaw.includes('.')
          ? minutesFromHours(otRaw) : (Number(otRaw) || 0);
        const firstIn = col(rec, 'In Time', 'First In', 'Punch In', 'first_in') || null;
        const lastOut = col(rec, 'Out Time', 'Last Out', 'Punch Out', 'last_out') || null;
        const day: any = {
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
        };
        attendanceDays.push(day);
      }
    }

    const ctc = col(rec, 'CTC', 'Annual CTC', 'ctc_paise', 'ctc');
    if (ctc) {
      const paise = ctc.includes('.') ? String(Math.round(Number(ctc) * 100)) : ctc;
      const vf = col(rec, 'Effective From', 'Valid From', 'valid_from') || date || '';
      salaryVersions.push({
        employeeCode: code, employee_code: code,
        validFrom: vf, valid_from: vf,
        ctcPaise: paise, ctc_paise: paise,
      });
    }
  });

  return {
    employees: [...employeesMap.values()],
    salaryVersions,
    attendanceDays,
    bankAccounts: [],
    tdsDeclarations: [],
    errors,
  };
}
