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
  engineVersion: string;
  runHash: string;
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
