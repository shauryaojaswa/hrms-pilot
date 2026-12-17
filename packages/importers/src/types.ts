export interface ImportedEmployee {
  employeeCode: string;
  employee_code?: string;
  name?: string;
  dateOfJoining?: string;
  date_of_joining?: string;
  dateOfBirth?: string;
  date_of_birth?: string;
  gender?: string;
  stateCode?: string;
  state_code?: string;
  [key: string]: unknown;
}

export interface ImportedSalaryVersion {
  employeeCode: string;
  employee_code?: string;
  validFrom?: string;
  valid_from?: string;
  ctcPaise?: string;
  ctc_paise?: string;
  components?: Record<string, string>;
  [key: string]: unknown;
}

export interface ImportedAttendanceDay {
  employeeCode: string;
  employee_code?: string;
  date: string;
  day_date?: string;
  status: string;
  workedMinutes: number;
  worked_minutes?: number;
  otMinutes: number;
  ot_minutes?: number;
  firstIn?: string | null;
  first_in?: string | null;
  lastOut?: string | null;
  last_out?: string | null;
  [key: string]: unknown;
}

export interface ImportResult {
  employees: ImportedEmployee[];
  salaryVersions: ImportedSalaryVersion[];
  attendanceDays: ImportedAttendanceDay[];
  errors: { row: number; message: string }[];
}