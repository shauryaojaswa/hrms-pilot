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
  /** Statement line kind (EARNING / DEDUCTION / EMPLOYER / INFO) — signs statutory arrears. */
  kind?: string;
}

/** PF wage bases recovered from the PF line trace of a run. */
export interface ExportPfWageBases {
  /** Statutory wages the PF segments were computed on (uncapped), paise. */
  wagesPaise: string;
  /** Wages after the rule-pack ceiling — the ECR "EPF wages", paise. */
  contributionWagePaise: string;
  /** Highest PF wage ceiling in force for the run, paise. */
  ceilingPaise: string;
  /**
   * Exact per-segment EPS wage base summed from the PF trace (F-32/F-44).
   * Absent on traces written before the v0.3.0 engine or for a non-EPS member.
   */
  epsWagesPaise?: string;
  /** Exact per-segment EDLI wage base summed from the PF trace. */
  edliWagesPaise?: string;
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

/**
 * Whether the layout has been validated against the portal.
 *
 * `UNVERIFIED` until somebody has checked the file with the portal: a file
 * that looks official but has never been checked is the most dangerous thing
 * this product can hand a user.
 */
export interface ExportVerification {
  status: 'UNVERIFIED' | 'VERIFIED';
  note: string;
}

/** The response of every `GET /v1/exports/*` route. */
export interface ExportFile {
  filename: string;
  contentType: string;
  /** The file body: the statutory files are text. */
  content: string;
  verification?: ExportVerification;
}

/**
 * An export that is a real FILE - bytes, not text.
 *
 * The ESI file the portal is said to want is a spreadsheet, so it is one.
 */
export interface ExportWorkbook {
  filename: string;
  contentType: string;
  /** The workbook bytes. */
  content: Buffer;
  verification?: ExportVerification;
}
