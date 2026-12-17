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

export interface ImportedBankAccount {
  employeeCode: string;
  employee_code?: string;
  accountHolder?: string;
  account_holder?: string;
  accountNumber?: string;
  account_number?: string;
  ifsc?: string;
  bankName?: string;
  bank_name?: string;
  isPrimary?: boolean | string;
  is_primary?: boolean | string;
  [key: string]: unknown;
}

export interface ImportedTdsDeclaration {
  employeeCode: string;
  employee_code?: string;
  regime?: string;
  financialYear?: string;
  financial_year?: string;
  hraMonthlyRentPaise?: string | null;
  hra_monthly_rent_paisa?: string | null;
  hraCity?: string | null;
  hra_city?: string | null;
  childrenCount?: number | string;
  children_count?: number | string;
  annualClaims?: Record<string, string>;
  annual_claims?: Record<string, string>;
  section80CPaise?: string;
  section80DPaise?: string;
  section80CCD1BPaise?: string;
  section80GPaise?: string;
  section80TTAPaise?: string;
  section80EPaise?: string;
  section80GGPaise?: string;
  previousEmployerIncomePaise?: string;
  previous_employer_income_paisa?: string;
  previousEmployerTdsPaise?: string;
  previous_employer_tds_paisa?: string;
  annualEmployerNpsPaise?: string;
  annual_employer_nps_paisa?: string;
  [key: string]: unknown;
}

export interface ImportResult {
  employees: ImportedEmployee[];
  salaryVersions: ImportedSalaryVersion[];
  attendanceDays: ImportedAttendanceDay[];
  bankAccounts: ImportedBankAccount[];
  tdsDeclarations: ImportedTdsDeclaration[];
  errors: { row: number; message: string }[];
}