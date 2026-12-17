// Excel export importer (CSV saved from Excel).
//
// Column mapping table (Excel headers often have spaces/case variants):
//   employee_code   <- "Employee Code" | "EmpCode" | "Code"
//   name            <- "Employee Name" | "Name"
//   date_of_joining <- "DOJ" | "Date of Joining"
//   date            <- "Date"
//   status          <- "Status"
//   worked_minutes  <- "Worked Minutes" | "WorkedMinutes" | "Minutes Worked"
//   ot_minutes      <- "OT Minutes" | "OTMinutes"
//   first_in        <- "First In" | "FirstIn"
//   last_out        <- "Last Out" | "LastOut"
//   ctc_paise       <- "CTC" | "Annual CTC" | "ctc_paise" (RUPEES -> paise) [optional]
//   date_of_birth   <- "DOB" | "Date of Birth" | "date_of_birth"
//   gender          <- "Gender" | "gender"
//   state_code      <- "State" | "State Code" | "state_code"
import { parseCsv, toObjects, col } from './csv.js';
import { mapStatus, minutesFromHours } from './status.js';
import type { ImportResult } from './types.js';

export function importExcel(csv: string): ImportResult {
  const rows = parseCsv(csv);
  const { records } = toObjects(rows);
  const employeesMap = new Map<string, any>();
  const salaryVersions: any[] = [];
  const attendanceDays: any[] = [];
  const errors: { row: number; message: string }[] = [];

  records.forEach((rec, idx) => {
    const rowNo = idx + 2;
    const code = col(rec, 'Employee Code', 'EmpCode', 'EmployeeCode', 'Code', 'employee_code', 'code');
    if (!code) { errors.push({ row: rowNo, message: 'missing employee_code' }); return; }
    if (!employeesMap.has(code)) {
      const name = col(rec, 'Employee Name', 'Name', 'employee_name');
      const doj = col(rec, 'DOJ', 'Date of Joining', 'date_of_joining');
      const dob = col(rec, 'DOB', 'Date of Birth', 'date_of_birth');
      const gender = col(rec, 'Gender', 'gender');
      const state = col(rec, 'State', 'State Code', 'state_code');
      const emp: any = { employeeCode: code, employee_code: code };
      if (name) emp.name = name;
      if (doj) { emp.dateOfJoining = doj; emp.date_of_joining = doj; }
      if (dob) { emp.dateOfBirth = dob; emp.date_of_birth = dob; }
      if (gender) emp.gender = gender;
      if (state) { emp.stateCode = state; emp.state_code = state; }
      employeesMap.set(code, emp);

      // The annual CTC, in rupees, becomes a paise salary version. Without it
      // the employee has no salary and cannot be paid.
      const ctcRaw = col(rec, 'CTC', 'Annual CTC', 'ctc', 'ctc_paise');
      if (ctcRaw) {
        const rupees = Number(ctcRaw.replace(/[,\s]/g, ''));
        if (Number.isFinite(rupees) && rupees > 0) {
          const paise = Math.round(rupees * 100).toString();
          salaryVersions.push({
            employeeCode: code,
            employee_code: code,
            validFrom: doj || undefined,
            valid_from: doj || undefined,
            ctcPaise: paise,
            ctc_paise: paise,
          });
        } else {
          errors.push({ row: rowNo, message: `CTC "${ctcRaw}" is not a positive number` });
        }
      }
    }
    const date = col(rec, 'Date', 'date');
    const statusRaw = col(rec, 'Status', 'status');
    if (date && statusRaw) {
      const status = mapStatus(statusRaw);
      if (!status) errors.push({ row: rowNo, message: `unknown status "${statusRaw}"` });
      else {
        const workedRaw = col(rec, 'Worked Minutes', 'WorkedMinutes', 'Minutes Worked', 'worked_minutes');
        const otRaw = col(rec, 'OT Minutes', 'OTMinutes', 'ot_minutes');
        const worked = workedRaw.includes(':') || workedRaw.includes('.')
          ? minutesFromHours(workedRaw) : (Number(workedRaw) || 0);
        const ot = otRaw.includes(':') || otRaw.includes('.')
          ? minutesFromHours(otRaw) : (Number(otRaw) || 0);
        const firstIn = col(rec, 'First In', 'FirstIn', 'first_in') || null;
        const lastOut = col(rec, 'Last Out', 'LastOut', 'last_out') || null;
        attendanceDays.push({
          employeeCode: code, employee_code: code,
          date, day_date: date,
          status,
          workedMinutes: worked, worked_minutes: worked,
          otMinutes: ot, ot_minutes: ot,
          firstIn, first_in: firstIn,
          lastOut, last_out: lastOut,
        });
      }
    }
  });

  return { employees: [...employeesMap.values()], salaryVersions, attendanceDays, errors };
}
