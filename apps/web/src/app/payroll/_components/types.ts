export type ComponentKind = 'EARNING' | 'DEDUCTION' | 'EMPLOYER' | 'INFORMATIONAL';

export interface TraceNode {
  rule: string;
  formula?: string;
  inputs?: Record<string, string | number | boolean | null>;
  rulePack?: { code: string; version: string };
  rounding?: string;
  notes?: string[];
  children?: TraceNode[];
}

export interface PayrollLine {
  code: string;
  name: string;
  kind: ComponentKind;
  amountPaise: string;
  quantity?: string;
  rate?: string;
  trace: TraceNode;
}

export interface PayrollException {
  code: string;
  severity: 'BLOCKER' | 'WARNING';
  message: string;
}

export interface PayrollResult {
  employeeId: string;
  employeeCode: string;
  /** The employee's name. Without it a screen has only the code to show. */
  fullName?: string;
  lines: PayrollLine[];
  grossPaise: string;
  employeeDeductionsPaise: string;
  netPaise: string;
  employerContributionsPaise: string;
  lopImpactPaise: string;
  payableDays: string;
  lopDays: string;
  factor: string;
  statutoryWagesPaise: string;
  paymentWagesPaise: string;
  wageAddBackPaise: string;
  rulePackVersions: Record<string, string>;
  engineVersion: string;
  inputHash: string;
  outputHash: string;
  exceptions: PayrollException[];
}

export interface RunSummary {
  runId: string;
  status: string;
  /** REGULAR, OFF_CYCLE, ARREARS, SUPPLEMENTARY, settlement kinds, BONUS. */
  runKind?: string;
  /**
   * Why the run failed, when it failed. A FAILED run with no reason is a
   * screen saying "broken" and nothing to act on.
   */
  failureReason?: string | null;
  /** When computing started, so a "Computing" run can show a clock. */
  createdAt?: string;
  engineVersion: string;
  runHash: string;
  /** The Indian financial year the run pays ('YYYY-YY'), e.g. '2026-27'. */
  financialYear?: string;
  /**
   * The month and year the run pays. Without these a screen cannot say
   * WHICH month a run is for and shows a truncated run id instead.
   */
  periodYear?: number;
  periodMonth?: number;
  /**
   * Which TDS-on-salary form and section this run's TDS statement uses:
   * Form 24Q / section 192 for FY 2025-26 and earlier, Form 138 / section
   * 392(1) of the Income-tax Act 2025 from FY 2026-27. The API decides it
   * (apps/api/src/exports/tds-form.ts); the screen only shows it.
   */
  tdsForm?: { form: string; label: string; section: string; financialYear: string };
  totalGrossPaise: string;
  totalDeductionsPaise: string;
  totalNetPaise: string;
  totalEmployerPaise: string;
  employeeCount: number;
  blockers: { employeeCode: string; code: string; message: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
}

export interface PayrollRunResult {
  results: PayrollResult[];
  totals: {
    totalGrossPaise: string;
    totalDeductionsPaise: string;
    totalNetPaise: string;
    totalEmployerPaise: string;
  };
  blockers: { employeeCode: string; code: string; message: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
}

export interface RunDetail {
  run: RunSummary & {
    periodStart?: string;
    periodEnd?: string;
    financialYear?: string;
    createdAt?: string;
    approvedBy?: string;
    createdBy?: string;
    previousRunId?: string;
    previousRun?: RunSummary;
  };
  lines?: PayrollLine[];
  statements?: any[];
  results?: PayrollResult[];
}

export interface ExceptionItem {
  employeeCode: string;
  code: string;
  message: string;
  severity?: 'BLOCKER' | 'WARNING';
  scope?: string;
}
