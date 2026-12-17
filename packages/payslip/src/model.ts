/**
 * The payslip document model.
 *
 * A payslip is a PRESENTATION of an already-computed PayrollResult: this module
 * never recomputes money. Totals are copied straight from the result, lines are
 * only regrouped by kind, and every amount stays integer paise (bigint) until a
 * renderer formats it through @hrms/money.
 */
import type { PayrollLine, PayrollResult } from '@hrms/payroll-engine';

export interface PayslipInput {
  employee: {
    employeeCode: string;
    fullName: string;
    designation?: string;
    department?: string;
    location?: string;
    dateOfJoining?: string;
    bankAccountLast4?: string;
  };
  period: { year: number; month: number; label: string; periodStart: string; periodEnd: string };
  result: PayrollResult;
  company: {
    name: string;
    addressLines?: string[];
    gstin?: string;
    pan?: string;
    pfCode?: string;
    esiCode?: string;
  };
  rulePackVersions?: Record<string, string>;
}

/** One printed row: the engine's code, a human label and the amount in paise. */
export interface PayslipLine {
  code: string;
  label: string;
  amountPaise: bigint;
}

export interface PayslipModel {
  employee: PayslipInput['employee'];
  period: PayslipInput['period'];
  company: PayslipInput['company'];
  earnings: PayslipLine[];
  deductions: PayslipLine[];
  employerContributions: PayslipLine[];
  informational: PayslipLine[];
  totals: {
    grossPaise: bigint;
    totalDeductionsPaise: bigint;
    netPaise: bigint;
    employerCostPaise: bigint;
  };
  statutory: {
    pfEmployeePaise?: bigint;
    pfEmployerPaise?: bigint;
    esiEmployeePaise?: bigint;
    esiEmployerPaise?: bigint;
    ptPaise?: bigint;
    lwfEmployeePaise?: bigint;
    lwfEmployerPaise?: bigint;
  };
  attendance: { payableDays: string; lopDays: string; factor: string };
  warnings: string[];
  rulePackVersions: Record<string, string>;
}

/**
 * Statutory components are identified by their engine line code. The codes are
 * a contract with @hrms/payroll-engine's statutory module; a missing line simply
 * leaves the field undefined rather than printing a fabricated zero.
 */
const STATUTORY_FIELDS: ReadonlyArray<{
  code: string;
  field: keyof PayslipModel['statutory'];
}> = [
  { code: 'PF_EMPLOYEE', field: 'pfEmployeePaise' },
  { code: 'PF_EMPLOYER', field: 'pfEmployerPaise' },
  { code: 'ESI_EMPLOYEE', field: 'esiEmployeePaise' },
  { code: 'ESI_EMPLOYER', field: 'esiEmployerPaise' },
  { code: 'PT', field: 'ptPaise' },
  { code: 'LWF_EMPLOYEE', field: 'lwfEmployeePaise' },
  { code: 'LWF_EMPLOYER', field: 'lwfEmployerPaise' },
];

function toPayslipLine(line: PayrollLine): PayslipLine {
  return { code: line.code, label: line.name, amountPaise: line.amountPaise };
}

/** Preserves the engine's emission order — payslips are never sorted. */
function ofKind(lines: readonly PayrollLine[], kind: PayrollLine['kind']): PayslipLine[] {
  return lines.filter((line) => line.kind === kind).map(toPayslipLine);
}

export function buildPayslipModel(input: PayslipInput): PayslipModel {
  const { result } = input;

  const statutory: PayslipModel['statutory'] = {};
  for (const { code, field } of STATUTORY_FIELDS) {
    const found = result.lines.find((line) => line.code === code);
    if (found) statutory[field] = found.amountPaise;
  }

  return {
    employee: input.employee,
    period: input.period,
    company: input.company,
    earnings: ofKind(result.lines, 'EARNING'),
    deductions: ofKind(result.lines, 'DEDUCTION'),
    employerContributions: ofKind(result.lines, 'EMPLOYER'),
    informational: ofKind(result.lines, 'INFORMATIONAL'),
    totals: {
      grossPaise: result.grossPaise,
      totalDeductionsPaise: result.employeeDeductionsPaise,
      netPaise: result.netPaise,
      // Both terms are result fields; nothing is summed from the printed lines.
      employerCostPaise: result.grossPaise + result.employerContributionsPaise,
    },
    statutory,
    attendance: {
      payableDays: result.payableDays,
      lopDays: result.lopDays,
      factor: result.factor,
    },
    warnings: result.exceptions.map(
      (exception) => `[${exception.severity}] ${exception.code}: ${exception.message}`,
    ),
    rulePackVersions: input.rulePackVersions ?? result.rulePackVersions,
  };
}
