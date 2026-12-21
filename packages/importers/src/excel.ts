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
//   bank account    <- "Account Holder" | "account_holder", "Account Number" | "account_number",
//                      "IFSC Code" | "IFSC" | "ifsc", "Bank Name" | "bank_name",
//                      "Is Primary" | "is_primary"
//   tds declaration <- "Regime" | "regime", "Financial Year" | "financial_year",
//                      "Declared Rent" | "hra_monthly_rent_paisa", "HRA City" | "hra_city",
//                      "Children Count" | "children_count", claims JSON, section 80* columns,
//                      "Previous Employer Income" | "previous_employer_income_paisa", etc.
import { parseCsv, toObjects, col, colKey } from './csv.js';
import { rupeesToPaiseExact, isPaiseColumn, isPaiseString } from './money.js';
import { mapStatus, minutesFromHours } from './status.js';
import type { ImportResult } from './types.js';

function isPrimaryValue(raw: string): boolean {
  const v = raw.trim().toLowerCase();
  return v === 'true' || v === 'yes' || v === '1' || v === 'y' || v === 'primary';
}

function numOrStr(raw: string): number | string {
  const n = Number(raw);
  if (Number.isInteger(n)) return n;
  return raw;
}


/**
 * Reads a money column.
 *
 * A column whose header says paise holds paise; every other money column
 * holds rupees and is converted exactly. Reading 50,000 rupees of declared
 * rent as 50,000 paise would shrink the HRA exemption a hundredfold, and
 * that error would only show up as too much tax withheld.
 */
function moneyColumn(
  rec: Record<string, string>,
  names: string[],
): { paise: string } | { error: string } | null {
  const raw = col(rec, ...names);
  if (!raw) return null;
  const header = colKey(rec, ...names);
  if (isPaiseColumn(header)) {
    if (!isPaiseString(raw)) return { error: `"${raw}" is not an integer paise amount` };
    return { paise: raw.trim() };
  }
  const paise = rupeesToPaiseExact(raw);
  if (paise === null) return { error: `"${raw}" is not a rupee amount` };
  return { paise };
}

export function importExcel(csv: string): ImportResult {
  const rows = parseCsv(csv);
  const { records } = toObjects(rows);
  return importRecords(records);
}

/**
 * The rows of an employee file, whatever carried them.
 *
 * A CSV saved from Excel and a real `.xlsx` workbook reach the same rows: the
 * headers are the same, the values are the same strings, and the row numbers
 * are the same (the header is row 1). Everything below this point - and every
 * row-level error - is therefore identical for both.
 */
export function importRecords(records: Record<string, string>[]): ImportResult {
  const employeesMap = new Map<string, any>();
  const salaryVersions: any[] = [];
  const attendanceDays: any[] = [];
  const bankAccounts: any[] = [];
  const tdsDeclarations: any[] = [];
  const errors: { row: number; message: string }[] = [];
  /** Every code the file names, and the row it was named on. */
  const seenCodes = new Map<string, number>();
  /** The codes that carry at least one day of attendance. */
  const attendanceCodes = new Set<string>();

  records.forEach((rec, idx) => {
    const rowNo = idx + 2;
    const code = col(rec, 'Employee Code', 'EmpCode', 'EmployeeCode', 'Code', 'employee_code', 'code');
    if (!code) { errors.push({ row: rowNo, message: 'missing employee_code' }); return; }
    if (!seenCodes.has(code)) seenCodes.set(code, rowNo);

    const name = col(rec, 'Employee Name', 'Name', 'employee_name');
    const doj = col(rec, 'DOJ', 'Date of Joining', 'date_of_joining');
    const dob = col(rec, 'DOB', 'Date of Birth', 'date_of_birth');
    const gender = col(rec, 'Gender', 'gender');
    const state = col(rec, 'State', 'State Code', 'state_code');
    const ctcRaw = col(rec, 'CTC', 'Annual CTC', 'ctc', 'ctc_paise');
    const accountNumber = col(rec, 'Account Number', 'AccountNumber', 'account_number', 'accountNumber');
    const ifsc = col(rec, 'IFSC Code', 'IFSC', 'ifsc', 'ifsc_code', 'IFSCCode');
    const regimeRaw = col(rec, 'Regime', 'regime', 'Tax Regime', 'tax_regime');
    const fyRaw = col(rec, 'Financial Year', 'financial_year', 'FY', 'fy');
    const rentRaw = col(rec, 'Declared Rent', 'hra_monthly_rent_paisa', 'HRA Rent', 'rent', 'hra_monthly_rent');
    const childrenRaw = col(rec, 'Children Count', 'children_count', 'Children', 'children');
    const prevIncomeRaw = col(rec, 'Previous Employer Income', 'previous_employer_income_paisa', 'Prev Employer Income', 'prev_employer_income');
    const prevTdsRaw = col(rec, 'Previous Employer TDS', 'previous_employer_tds_paisa', 'Prev Employer TDS', 'prev_employer_tds');
    const npsRaw = col(rec, 'Employer NPS', 'annual_employer_nps_paisa', 'NPS Contribution', 'employer_nps');
    const cityRaw = col(rec, 'HRA City', 'hra_city', 'City', 'city');
    const claimsRaw = col(rec, 'Annual Claims', 'annual_claims', 'Claims', 'claims');
    const hasTds = regimeRaw || fyRaw || rentRaw || childrenRaw || prevIncomeRaw || prevTdsRaw || npsRaw || claimsRaw ||
      col(rec, 'Section 80C', 'section_80c', '80C', 'section80CPaise');

    // A row that carries NO employee detail is an ATTENDANCE row: it NAMES an
    // employee, it does not DESCRIBE one.
    //
    // This is where a phantom employee used to be born. The importer created
    // an employee for every code it saw, so a mistyped code in an attendance
    // sheet - one character off - matched nobody, so the importer invented
    // somebody, and the invented somebody then joined the payroll with a name
    // made of the code. An attendance row creates NOBODY: its code must match
    // an employee that already exists, or the API reports the row as an error
    // (naming the row) and writes nothing.
    const describesAnEmployee =
      Boolean(name || doj || dob || gender || state || ctcRaw || accountNumber || ifsc || hasTds);

    if (!employeesMap.has(code) && describesAnEmployee) {
      const emp: any = { employeeCode: code, employee_code: code };
      if (name) emp.name = name;
      if (doj) { emp.dateOfJoining = doj; emp.date_of_joining = doj; }
      if (dob) { emp.dateOfBirth = dob; emp.date_of_birth = dob; }
      if (gender) emp.gender = gender;
      if (state) { emp.stateCode = state; emp.state_code = state; }
      employeesMap.set(code, emp);

      // The annual CTC, in rupees, becomes a paise salary version. Without it
      // the employee has no salary and cannot be paid.
      if (ctcRaw) {
        // Exactly, with BigInt: a float would lose a paisa on a large CTC.
        const ctcPaise = isPaiseColumn(colKey(rec, 'CTC', 'Annual CTC', 'ctc', 'ctc_paise'))
          ? isPaiseString(ctcRaw)
            ? ctcRaw.trim()
            : null
          : rupeesToPaiseExact(ctcRaw);
        if (ctcPaise !== null && BigInt(ctcPaise) > 0n) {
          const paise = ctcPaise;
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

      // Bank account (optional). Never fabricate: require IFSC if a number is given.
      if (accountNumber) {
        const holder = col(rec, 'Account Holder', 'AccountHolder', 'account_holder', 'accountHolder') || name || code;
        if (!ifsc) {
          errors.push({ row: rowNo, message: `bank account for ${code} has no IFSC code` });
        } else {
          const bankName = col(rec, 'Bank Name', 'BankName', 'bank_name', 'bankName');
          const primaryRaw = col(rec, 'Is Primary', 'is_primary', 'Primary', 'primary');
          bankAccounts.push({
            employeeCode: code,
            employee_code: code,
            accountHolder: holder,
            account_holder: holder,
            accountNumber: accountNumber.replace(/\s/g, ''),
            account_number: accountNumber.replace(/\s/g, ''),
            ifsc: ifsc.toUpperCase(),
            bankName: bankName || undefined,
            bank_name: bankName || undefined,
            isPrimary: primaryRaw ? isPrimaryValue(primaryRaw) : true,
            is_primary: primaryRaw ? isPrimaryValue(primaryRaw) : true,
          });
        }
      }

      // TDS declaration (optional). Validate lazily in service; here just shape.
      if (hasTds) {
        const tds: any = { employeeCode: code, employee_code: code };
        // A declaration with an unreadable amount is NOT carried forward: the
        // operator must fix the file, not inherit a broken declaration.
        let declarationHasError = false;
        if (regimeRaw) tds.regime = regimeRaw.toUpperCase();
        if (fyRaw) { tds.financialYear = fyRaw; tds.financial_year = fyRaw; }
        const rent = moneyColumn(rec, ['Declared Rent', 'hra_monthly_rent_paisa', 'HRA Rent', 'rent', 'hra_monthly_rent']);
        if (rent && 'error' in rent) {
          errors.push({ row: rowNo, message: `declared rent: ${rent.error}` });
          declarationHasError = true;
        } else if (rent) {
          tds.hraMonthlyRentPaise = rent.paise;
          tds.hra_monthly_rent_paisa = rent.paise;
        }
        if (cityRaw) { tds.hraCity = cityRaw; tds.hra_city = cityRaw; }
        if (childrenRaw) { tds.childrenCount = numOrStr(childrenRaw); tds.children_count = numOrStr(childrenRaw); }
        const prevIncome = moneyColumn(rec, ['Previous Employer Income', 'previous_employer_income_paisa', 'Prev Employer Income', 'prev_employer_income']);
        if (prevIncome && 'error' in prevIncome) {
          errors.push({ row: rowNo, message: `previous employer income: ${prevIncome.error}` });
          declarationHasError = true;
        } else if (prevIncome) {
          tds.previousEmployerIncomePaise = prevIncome.paise;
          tds.previous_employer_income_paisa = prevIncome.paise;
        }
        const prevTds = moneyColumn(rec, ['Previous Employer TDS', 'previous_employer_tds_paisa', 'Prev Employer TDS', 'prev_employer_tds']);
        if (prevTds && 'error' in prevTds) {
          errors.push({ row: rowNo, message: `previous employer TDS: ${prevTds.error}` });
          declarationHasError = true;
        } else if (prevTds) {
          tds.previousEmployerTdsPaise = prevTds.paise;
          tds.previous_employer_tds_paisa = prevTds.paise;
        }
        const nps = moneyColumn(rec, ['Employer NPS', 'annual_employer_nps_paisa', 'NPS Contribution', 'employer_nps']);
        if (nps && 'error' in nps) {
          errors.push({ row: rowNo, message: `employer NPS: ${nps.error}` });
          declarationHasError = true;
        } else if (nps) {
          tds.annualEmployerNpsPaise = nps.paise;
          tds.annual_employer_nps_paisa = nps.paise;
        }
        if (claimsRaw) {
          try {
            const parsed = JSON.parse(claimsRaw);
            tds.annualClaims = parsed;
            tds.annual_claims = parsed;
          } catch {
            declarationHasError = true;
            errors.push({ row: rowNo, message: `annual claims JSON invalid: ${claimsRaw}` });
          }
        }
        // section 80 columns heuristic
        const sectionMap: Array<[string[], string]> = [
          [['Section 80C', 'section_80c', '80C', 'section80CPaise'], 'section80CPaise'],
          [['Section 80D', 'section_80d', '80D', 'section80DPaise'], 'section80DPaise'],
          [['Section 80CCD1B', 'section_80ccd_1b', '80CCD1B', 'section80CCD1BPaise'], 'section80CCD1BPaise'],
          [['Section 80G', 'section_80g', '80G', 'section80GPaise'], 'section80GPaise'],
          [['Section 80TTA', 'section_80tta', '80TTA', 'section80TTAPaise'], 'section80TTAPaise'],
          [['Section 80E', 'section_80e', '80E', 'section80EPaise'], 'section80EPaise'],
          [['Section 80GG', 'section_80gg', '80GG', 'section80GGPaise'], 'section80GGPaise'],
        ];
        for (const [names, field] of sectionMap) {
          const value = moneyColumn(rec, names);
          if (value && 'error' in value) {
            errors.push({ row: rowNo, message: `${field}: ${value.error}` });
            declarationHasError = true;
          } else if (value) {
            tds[field] = value.paise;
          }
        }
        if (!declarationHasError) tdsDeclarations.push(tds);
      }
    }
    const date = col(rec, 'Date', 'date');
    const statusRaw = col(rec, 'Status', 'status');
    if (date && statusRaw) {
      attendanceCodes.add(code);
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
          // The row of the FILE this day came from. An attendance row that
          // matches no employee is reported to the operator by its row, so
          // the row has to travel with it.
          row: rowNo,
        });
      }
    }
  });

  // A code that names neither an employee nor a day is a row that says
  // nothing: the file names an employee and describes neither one. It used to
  // become an employee named after the code; now it is REPORTED, because
  // importing nothing quietly is not an answer an operator can act on.
  for (const [code, row] of seenCodes) {
    if (employeesMap.has(code)) continue;
    if (attendanceCodes.has(code)) continue;
    errors.push({
      row,
      message:
        `employee "${code}" carries no name and no other detail, so there was nothing to import. ` +
        'The row was NOT imported and no employee was created.',
    });
  }

  return { employees: [...employeesMap.values()], salaryVersions, attendanceDays, bankAccounts, tdsDeclarations, errors };
}