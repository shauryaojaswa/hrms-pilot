/**
 * Shapes shared by the statutory export builders.
 *
 * The service normalises a payroll run into an `ExportRun`; the builders are
 * pure functions of that value, so every file format can be unit-tested
 * without a database. All money is an integer string of PAISE here — the
 * builders convert to the whole rupees the statutory files use.
 */

export interface ExportLine {
  code: string;
  amountPaise: string;
}

/** PF wage bases recovered from the PF line trace of a run. */
export interface ExportPfWageBases {
  /** Statutory wages the PF segments were computed on (uncapped), paise. */
  wagesPaise: string;
  /** Wages after the rule-pack ceiling — the ECR "EPF wages", paise. */
  contributionWagePaise: string;
  /** Highest PF wage ceiling in force for the run, paise. */
  ceilingPaise: string;
}

/** Annual TDS projection recovered from the TDS line trace. */
export interface ExportTdsProjection {
  taxableIncomePaise: string;
  /** Tax after rebate/marginal relief/surcharge, before cess. */
  taxPaise: string;
  cessPaise: string;
}

export interface ExportEmployee {
  employeeCode: string;
  fullName: string;
  uan: string | null;
  esicIpNumber: string | null;
  pan: string | null;
  /** Two-letter state code of the work location, e.g. 'MH'. */
  stateCode: string;
  /** Paid days in the period, from the frozen attendance summary. */
  paidDays: number;
  /** Non-contributory days (absent / LOP), from the frozen attendance summary. */
  ncpDays: number;
  grossPaise: string;
  deductionsPaise: string;
  netPaise: string;
  lines: readonly ExportLine[];
  pf: ExportPfWageBases | null;
  esiWagesPaise: string | null;
  tds: ExportTdsProjection | null;
}

export interface ExportRun {
  runId: string;
  period: { periodStart: string; periodEnd: string; financialYear: string };
  employees: readonly ExportEmployee[];
}

/** The response of every `GET /v1/exports/*` route. */
export interface ExportFile {
  filename: string;
  contentType: string;
  content: string;
  /**
   * Whether the layout has been validated against the portal.
   *
   * `UNVERIFIED` until somebody has checked the file with the portal: a file
   * that looks official but has never been checked is the most dangerous thing
   * this product can hand a user.
   */
  verification?: {
    status: 'UNVERIFIED' | 'VERIFIED';
    note: string;
  };
}
