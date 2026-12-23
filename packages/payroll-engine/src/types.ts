/**
 * Shared domain types for the payroll engine.
 *
 * Everything the engine consumes is a FROZEN SNAPSHOT — it never reads a
 * database, a clock, or an environment variable. Same input ⇒ same output.
 */
import type { Paise } from '@hrms/money';

export type ComponentKind = 'EARNING' | 'DEDUCTION' | 'EMPLOYER' | 'INFORMATIONAL';

/** How a computed amount is rounded before it becomes money. */
export type RoundingPolicy =
  | 'PAISE_HALF_UP'
  | 'PAISE_HALF_EVEN'
  | 'RUPEE_HALF_UP'
  | 'RUPEE_CEIL'
  | 'RUPEE_FLOOR';

/**
 * What a component IS, legally. Under the Code on Wages s.2(y) / Code on
 * Social Security s.2(88) the CHARACTER of a payment decides whether it is
 * wages, and therefore whether PF/ESI/bonus/gratuity apply.
 *
 * The mapping character → class lives in the WAGES rule-pack, not here: the
 * law can reclassify a character without a code change.
 */
export type WageCharacter =
  // Always wages (the s.2(y) inclusions + anything not enumerated as excluded)
  | 'BASIC'
  | 'DEARNESS_ALLOWANCE'
  | 'RETAINING_ALLOWANCE'
  | 'SPECIAL_ALLOWANCE'
  // Excluded from wages, but in the 50% test pool (s.2(y) clauses (a)–(i))
  | 'STATUTORY_BONUS'
  | 'HOUSE_ACCOMMODATION'
  | 'AMENITY_VALUE'
  | 'CONVEYANCE'
  | 'SPECIAL_EXPENSE'
  | 'HRA'
  | 'AWARD_SETTLEMENT'
  | 'OVERTIME'
  | 'COMMISSION'
  // In the denominator of the 50% test but never added back (clauses (j),(k))
  | 'GRATUITY'
  | 'RETRENCHMENT'
  // Not wages at all (MoLE FAQ: incentives, ESOP, variable pay, reimbursements)
  | 'VARIABLE_PAY'
  | 'ESOP'
  | 'REIMBURSEMENT'
  // Encashment of leave is not "wages" (Payment of Wages Act, s.2(y)): it is
  // outside the 50 % add-back and no provident fund is due on it.
  | 'LEAVE_ENCASHMENT';

/** Classification of a character under the WAGES rule-pack. */
export type WageClass = 'CORE' | 'EXCLUDED' | 'DENOMINATOR_ONLY' | 'OUTSIDE';

export type ExemptionKind =
  | 'NONE'
  | 'HRA'
  | 'LTA'
  | 'CHILDREN_EDUCATION'
  | 'HOSTEL'
  | 'TRANSPORT_DISABLED'
  | 'UNIFORM'
  | 'FOOD'
  | 'GIFT'
  | 'MEDICAL_REIMBURSEMENT';

export interface ComponentDef {
  code: string;
  name: string;
  kind: ComponentKind;
  /** FIXED = amount comes from the employee's salary version; FORMULA = derived. */
  source: 'FIXED' | 'FORMULA';
  /** Required when source === 'FORMULA'. Expression over other component codes. */
  formula?: string;
  rounding: RoundingPolicy;
  /** Apply LOP / service proration to this component. */
  prorate: boolean;
  /** Absorbs the rounding residual so component sums tie out exactly. */
  balancing: boolean;
  /** Legal character — drives the wage-base computation. */
  character: WageCharacter;
  /** Tax exemption character (old regime only for HRA/LTA/medical). */
  exemptUnder: ExemptionKind;
}

export interface SalaryStructure {
  code: string;
  name: string;
  components: ComponentDef[];
}

// ───────────────────────── Attendance ─────────────────────────

export type DayStatus =
  | 'PRESENT'
  | 'HALF_DAY'
  | 'ABSENT'
  | 'WEEKLY_OFF'
  | 'HOLIDAY'
  | 'PAID_LEAVE'
  | 'LOP_LEAVE'
  | 'ON_DUTY'
  | 'WFH'
  | 'MATERNITY';

/** One row of the attendance sheet — the biometric-derived truth for a day. */
export interface AttendanceDay {
  /** YYYY-MM-DD */
  date: string;
  status: DayStatus;
  workedMinutes: number;
  otMinutes: number;
}

/**
 * The attendance → payroll contract in aggregate form. Produced by the
 * attendance sheet and consumed by the engine. Day counts, never money.
 */
export interface AttendanceSummary {
  presentDays: number;
  /** Each half day contributes 0.5 LOP days. */
  halfDays: number;
  /** Unauthorised absence — 1.0 LOP each. */
  absentDays: number;
  /** Approved leave without pay — 1.0 LOP each. */
  lopLeaveDays: number;
  paidLeaveDays: number;
  weeklyOffDays: number;
  holidayDays: number;
  onDutyDays: number;
  otMinutes: number;
}

export interface OneTimeEntry {
  code: string;
  name: string;
  kind: 'EARNING' | 'DEDUCTION';
  amountPaise: Paise;
  /** Legal character — decides whether it enters the wage base. */
  character: WageCharacter;
  tdsWage: boolean;
  trace?: TraceNode;
}

export interface FbpEntry {
  /** Daily FBP amount in paise. */
  dailyPaise: Paise;
  /** YYYY-MM-DD inclusive; defaults to period start. */
  effectiveFrom?: string | null;
  /** YYYY-MM-DD inclusive; null = open-ended. */
  effectiveTo?: string | null;
}

export interface LoanEmi {
  code: string;
  name: string;
  amountPaise: Paise;
}

export interface TdsDeductions {
  section80C?: Paise;
  section80D?: Paise;
  section80CCD1B?: Paise;
  section80G?: Paise;
  section80TTA?: Paise;
  section80E?: Paise;
  section80GG?: Paise;
}

export interface TdsInput {
  regime: 'NEW' | 'OLD';
  /** Months of the financial year already processed (0 for April). */
  monthsElapsedBefore: number;
  /** Taxable salary (after exemptions) of those prior months. */
  ytdTaxablePaise: Paise;
  /** TDS already deducted in those prior months. */
  ytdTdsPaise: Paise;
  /** Professional tax already deducted (deductible u/s 16(iii) → s.19 ITA 2025). */
  ytdPtPaise: Paise;
  previousEmployerIncomePaise: Paise;
  previousEmployerTdsPaise: Paise;
  /** Annual declared deductions (old regime only). */
  deductions: TdsDeductions;
  hra: { monthlyRentPaise: Paise; city: string } | null;
  /** Children count for per-child allowance caps (Rule 280(2)). */
  childrenCount: number;
  /**
   * Annual exemption claims by kind (LTA, gift, medical…). Monthly exemptions
   * are computed by the engine from component amounts and pack caps.
   */
  annualClaims: Partial<Record<ExemptionKind, Paise>>;
  /** Projected annual employer NPS contribution (s.124 ITA 2025). */
  annualEmployerNpsPaise: Paise;
}

export interface SalarySlice {
  from?: string;
  to?: string;
  validFrom?: string;
  validTo?: string | null;
  effectiveFrom?: string;
  effectiveTo?: string | null;
  structure: SalaryStructure;
  monthly: Record<string, Paise>;
  label?: string;
  version?: {
    structure: SalaryStructure;
    monthly: Record<string, Paise>;
    validFrom?: string;
    validTo?: string | null;
    label?: string;
  };
}

export interface EmployeeSnapshot {
  employeeId: string;
  employeeCode: string;
  /** YYYY-MM-DD */
  joinDate: string;
  exitDate: string | null;
  /** State code for PT/LWF, e.g. 'KA', 'MH', 'TN'. */
  state: string;
  /** Local body for states where PT is levied by municipalities (Tamil Nadu). */
  localBody: string | null;
  structure: SalaryStructure;
  /** Monthly amounts for FIXED components (paise). */
  monthly: Record<string, Paise>;
  salarySlices?: SalarySlice[];
  salaryVersions?: SalarySlice[];
  slices?: SalarySlice[];
  versions?: SalarySlice[];
  revisions?: SalarySlice[];
  attendance: AttendanceSummary;
  /**
   * Day-level sheet rows. Optional, but REQUIRED for exact results when a
   * rule-pack changes mid-period (e.g. the 17 Sep 2026 PF ceiling change).
   */
  days: AttendanceDay[] | null;
  oneTime: OneTimeEntry[];
  /** Per-day FBP (food & beverage) allowances — paid per payable day, outside wages. */
  fbp?: FbpEntry[];
  loans: LoanEmi[];
  pf: {
    /** Covered under EPF at all. */
    applicable: boolean;
    /** CEILING = contribute on wages capped at the ceiling; ACTUAL = on full wages. */
    wageBasis: 'CEILING' | 'ACTUAL';
    /**
     * EPS membership. Under EPS 2026 this is decided by wages at the date of
     * joining (or at implementation of a ceiling change), NOT by current wages:
     * an above-ceiling employee gets no EPS and the full 12% goes to EPF.
     */
    epsEligible: boolean;
    vpfRate: string | null;
  };
  esi: { applicable: boolean };
  pt: {
    exempt: boolean;
    exemptReason?: string;
    /**
     * Null when the master data does not carry it. A state pack that needs it
     * (Maharashtra splits PT by gender, Karnataka exempts at 60+) then REFUSES
     * the run instead of guessing a slab - see `PT_INPUT_MISSING`.
     */
    gender: 'MALE' | 'FEMALE' | 'OTHER' | null;
    ageYears: number | null;
    /**
     * Operator-entered PT (client convention, O9). A digits-only paise string:
     * the engine replaces the state pack's PT decision with this amount and
     * raises a loud warning. Absent = the state pack decides, exactly as before.
     */
    manualOverridePaise?: string;
    /** Why the operator overrode the pack. Required by the API with the amount. */
    manualOverrideReason?: string;
  };
  lwf: {
    exempt: boolean;
    /** Managerial/supervisory staff — several states exclude them above a wage threshold. */
    supervisory: boolean;
    /** Operator-entered LWF employee share; same convention as `pt`. */
    manualOverridePaise?: string;
    manualOverrideReason?: string;
  };
  gratuity: { eligible: boolean; yearsOfService: string };
  /**
   * Statutory bonus eligibility needs days worked in the accounting year
   * (≥30 days) — the engine cannot infer it from one period's sheet.
   */
  bonus: { daysWorkedInYear: number | null };
  tds: TdsInput | null;
  /**
   * Rostered day-off dates (YYYY-MM-DD) for this employee in the period, derived
   * from the effective-dated shift roster. Absent when no roster applies - the
   * sheet then stands as-is.
   */
  rosteredOffDates?: string[] | null;
  /** Full-and-final settlement markers and terminal-dues data (only what the data supports). */
  settlement?: boolean;
  finalSettlement?: boolean;
  isFinalSettlement?: boolean;
  runKind?: string;
  leaveEncashmentDays?: number | null;
  leaveBalanceDays?: number | null;
  noticePayDays?: number | null;
  noticePeriodDays?: number | null;
  /**
   * Present ONLY for apprentice engagement types (`APPRENTICE_NAPS` /
   * `APPRENTICE_NATS`) so the engine can raise the loud owner-decision-7
   * warning. Left absent for non-apprentices so their snapshot hash never
   * changes for a field they do not use.
   */
  employmentType?: string | null;
}

export interface PayrollPolicy {
  /** FIXED_DIVISOR = gross × (1 − LOP/divisor); CALENDAR_DAYS = payable/daysInPeriod. */
  lopModel: 'FIXED_DIVISOR' | 'CALENDAR_DAYS';
  lopDivisor: number;
  /** Overtime daily rate = wages ÷ otDivisorDays (Central Rules: 26). */
  otDivisorDays: number;
  otHoursPerDay: number;
  /** String rate, e.g. '2' for double wages. */
  otMultiplier: string;
  wageFloorEnabled: boolean;
  gratuityProvisionRate: string;
  bonusProvisionRate: string;
  /** Optional floor for a NET-pay breach warning (bigint or decimal string, so it can travel as JSON). */
  minimumNetPaise: Paise | string | null;
  /**
   * Client convention (opt-in): compute the ESI wage base from these specific
   * earning component codes and matching one-time EARNING entries, instead
   * of the rule-pack's statutory or gross base. Null/omitted = rule-pack base
   * (the statutory default). Never a branch on tenant: a per-company setting.
   */
  esiWageComponents?: string[] | null;
  /**
   * `BALANCE` (default) moves the proration rounding residual to a balancing
   * component or a ROUNDING_ADJUSTMENT line; `COMPONENT_SUM` takes each
   * component's rounded amount as final, so the statement IS the sum of the
   * component lines. Σ lines = statement holds in both modes.
   */
  roundingReconciliation?: 'BALANCE' | 'COMPONENT_SUM';
  /**
   * API-level approval gate (read by PayrollService.approve; the engine
   * itself ignores it). When true, approving a run is refused unless every
   * in-service employee-day of its period carries an attendance lock.
   */
  requireLockedAttendance?: boolean;
  /**
   * Short-period credit (opt-in, default off). When true, prorated earnings
   * also carry the factor `min(1, daysInPeriod / lopDivisor)`: a 19-day
   * transition period pays at most 19/30 of a month instead of a full one.
   * The factor is recorded on every prorated line's trace, so the run
   * manifest shows exactly what was applied. Absent or false: unchanged.
   */
  periodCredit?: boolean;
  /**
   * Decide the employee's ESI applicability flag when a salary version is
   * created (opt-in, default off). Off: `createSalaryVersion` never touches
   * `statutory_flags`. On: the flag is derived from `esiApplicabilityComponents`
   * (or `esiWageComponents`, or the statutory wage base) against the ESI pack's
   * `wageLimitPaise`; apprentices stay off (owner decision 7).
   */
  esiAutoApplicability?: boolean;
  /**
   * Component codes forming the FIXED ESI applicability basis. Omitted: use
   * `esiWageComponents` when non-empty, else the engine's statutory wage base.
   */
  esiApplicabilityComponents?: string[] | null;
  /**
   * What pre-flight does when an employee's wage and ESI flag disagree:
   * `WARN` (default when the check is enabled) or `BLOCK`.
   */
  esiLimitCrossingAction?: 'WARN' | 'BLOCK';
  /**
   * Client convention (opt-in, default off): gross incentive earnings up by
   * this decimal rate (e.g. '0.0075') so the ESIC share is charged on the
   * add-on too. Absent or '0' = off; the statutory packs are unchanged.
   */
  incentiveGrossUpRate?: string;
  /** One-time earning codes to gross up. Empty/omitted = ['INCENTIVE']. */
  incentiveGrossUpCodes?: string[] | null;
}

export interface PeriodContext {
  /** YYYY-MM-DD, inclusive */
  periodStart: string;
  periodEnd: string;
  /** e.g. '2026-27' */
  financialYear: string;
}

export interface TraceNode {
  rule: string;
  formula?: string;
  inputs?: Record<string, string | number | boolean | null>;
  rulePack?: { code: string; version: string };
  rounding?: string;
  notes?: string[];
  children?: TraceNode[];
  slices?: { from: string; to: string; amountPaise: string; factor?: string }[];
  arrears?: {
    version?: string | null;
    periodLabel?: string;
    periodStart?: string;
    periodEnd?: string;
    beforePaise?: string;
    afterPaise?: string;
    deltaPaise?: string;
  };
}

export interface PayrollLine {
  code: string;
  name: string;
  kind: ComponentKind;
  amountPaise: Paise;
  quantity?: string;
  rate?: Paise;
  trace: TraceNode;
}

export type ExceptionSeverity = 'BLOCKER' | 'WARNING';

export interface PayrollException {
  code: string;
  severity: ExceptionSeverity;
  message: string;
}

export interface PayrollResult {
  employeeId: string;
  employeeCode: string;
  lines: PayrollLine[];
  grossPaise: Paise;
  employeeDeductionsPaise: Paise;
  netPaise: Paise;
  employerContributionsPaise: Paise;
  /** How much pay was lost to LOP / non-service days (informational). */
  lopImpactPaise: Paise;
  payableDays: string;
  lopDays: string;
  factor: string;
  /** Statutory "wages" (s.2(88)) used for PF/ESI/bonus/gratuity. */
  statutoryWagesPaise: Paise;
  /** Wages for the equal-pay / payment-of-wages limb (second proviso to s.2(y)). */
  paymentWagesPaise: Paise;
  /** Wages add-back triggered by the 50% rule (0 when not triggered). */
  wageAddBackPaise: Paise;
  rulePackVersions: Record<string, string>;
  engineVersion: string;
  inputHash: string;
  outputHash: string;
  exceptions: PayrollException[];
}
