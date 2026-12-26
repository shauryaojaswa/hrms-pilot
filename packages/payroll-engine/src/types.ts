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
  /** Cash allowance that is neither an enumerated exclusion nor basic/DA
   * (e.g. a per-day cash food allowance) — wages in every regime. */
  | 'OTHER_ALLOWANCE'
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
  /**
   * True when this deduction is an other-law statutory levy (TDS/PF/ESI/PT/LWF)
   * outside the s.18(3) non-statutory deduction cap. Carried from arrears so an
   * `ARREARS_PF_EMPLOYEE` line is never capped as if it were a private loan.
   */
  statutoryDeduction?: boolean;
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
   * Employee age in completed years at any time during the tax year (age on
   * 31 March). Optional for backward compatibility; 60–79 and 80+ select the
   * resident senior-citizen old-regime slabs (FA 2026 First Schedule Part I-B).
   */
  ageYears?: number;
  /** Residential status for rebate availability (resident individual only). */
  residentialStatus?: 'RESIDENT' | 'NON_RESIDENT';
  /**
   * Annual exemption claims by kind (LTA, gift, medical…). Monthly exemptions
   * are computed by the engine from component amounts and pack caps.
   */
  annualClaims: Partial<Record<ExemptionKind, Paise>>;
  /** Projected annual employer NPS contribution (s.124 ITA 2025). */
  annualEmployerNpsPaise: Paise;

  // ── F-13 / F-36 (ITA 2025 s.392(4)(a), s.397(2)(b), s.157 / Rule 73): optional
  // Form 122 / PAN / arrears-relief fields. Absent = exact legacy behaviour. ──
  /**
   * House-property loss declared by the employee (positive paise). Old regime
   * only, capped at ₹2,00,000 for inter-head set-off (s.109(1)(b)); blocked
   * under the new regime by s.202(2)(b)(ii). Needs Form 124 / Form 122 particulars.
   */
  housePropertyLossPaise?: Paise;
  /** Declared income from other heads (s.392(4)(a)) — added ONCE to annual income. */
  otherHeadIncomePaise?: Paise;
  /** Declared TDS/TCS credits on non-salary income (s.392(4)(a)) — subtracted ONCE from tax payable. */
  otherTdsTcsCreditPaise?: Paise;
  /**
   * Whether the employee has a valid PAN. When explicitly `false`, salary TDS
   * is raised to the s.397(2)(b)(i) 20% floor on estimated salary income
   * (unless `nonResidentPanExemptionVerified` applies). Absent = true (legacy).
   */
  panPresentAndValid?: boolean;
  /** Verified non-resident exemption from PAN-based higher deduction. */
  nonResidentPanExemptionVerified?: boolean;
  /**
   * s.157 arrears relief claim particulars (Rule 73 / Form 39; FY 2025-26 uses
   * s.89 / Form 10E). Prior-year tax figures are precomputed under each PRIOR
   * tax year's OWN law and supplied as data (no callbacks in a JSON snapshot).
   */
  arrearsRelief?: TdsArrearsReliefInput;
}

export interface TdsArrearsReliefInput {
  priorYears: Array<{
    financialYear: string;
    totalIncomeBeforeArrearsPaise: Paise;
    additionalSalaryPaise: Paise;
  }>;
  /** ALL additional salary received in receipt tax year (incl. current-year-related portion). */
  totalAdditionalArrearsReceivedPaise: Paise;
  /** Form 39 (TY 2026-27+) / Form 10E (FY 2025-26) filed and verified by employer. */
  claimFormFiledAndVerified: boolean;
  employeePanMatchesForm: boolean;
  /** Exact total tax (after rebate, surcharge, cess, s.516) under each prior FY's own rules at G and F. */
  priorYearTaxQuotes: Array<{
    financialYear: string;
    withoutArrearsTotalTaxPaise: Paise;
    withArrearsTotalTaxPaise: Paise;
  }>;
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
  /** Per-day FBP (food & beverage) cash allowances — paid per payable day; taxable salary and wages. */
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
    /**
     * Optional coverage start dates (employees.epf_member_from /
     * eps_member_from, migration 0093). Absent = the boolean above governs the
     * whole period. Present = coverage begins only from that date, so a split
     * September 2026 period can have EPS from 17 Sep and not before (EPFO FAQ
     * Q7 Scenario B) (F-32).
     */
    epfFrom?: string | null;
    epsFrom?: string | null;
  };
  esi: {
    applicable: boolean;
    /** Person with disability: the ESI wage limit is the higher pack limit (₹25,000). */
    disabled?: boolean;
  };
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
  gratuity: {
    eligible: boolean;
    yearsOfService: string;
    /**
     * Why the employment ended (F-39). Absent = RETIREMENT_OR_RESIGNATION.
     * DEATH / DISABLEMENT / OTHER_NOTIFIED waive the 5-year minimum under
     * s.53(1) CoSS; FTE_CONTRACT_EXPIRY uses the Rule 33 fixed-term route.
     */
    terminationReason?:
      | 'SUPERANNUATION'
      | 'RETIREMENT_OR_RESIGNATION'
      | 'DEATH'
      | 'DISABLEMENT'
      | 'FTE_CONTRACT_EXPIRY'
      | 'OTHER_NOTIFIED';
    /** s.53(1) proviso: working journalist qualifies after 3 years. */
    isWorkingJournalist?: boolean;
    /** s.19(2)(a)/(f) prior gratuity exemption allowed in earlier tax years (B in A − B). */
    priorGratuityExemptionPaise?: Paise;
    priorLeaveEncashmentExemptionPaise?: Paise;
    /** Average monthly s.19(2)(b) salary for 10 months before event (defaults to current s.19 salary when not recorded — traced). */
    avgMonthlySalaryLast10MonthsS19Paise?: Paise;
  };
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
  /** Non-cash Rule 15 perquisite inputs to value into TDS salary (never cash EARNING lines) (F-37). */
  perquisites?: PerquisiteInput[];
  /** Rule 278 LTA journey evidence items — OLD regime only exemption computed from actual fare caps (F-33/F-37). */
  ltaClaims?: LtaClaimInput[];
}

/** Non-cash Rule 15 perquisite valuation inputs (Income-tax Rules 2026 Rule 15; 1962 Rule 3 for FY 2025-26). */
export type PerquisiteInput =
  | {
      kind: 'FOOD';
      mode:
        | 'OFFICE_WORKING_HOURS_MEAL'
        | 'PAID_VOUCHER_EATING_JOINT'
        | 'CASH_MEAL_ALLOWANCE'
        | 'TEA_OR_SNACKS_WORKING_HOURS'
        | 'REMOTE_OR_OFFSHORE_WORKING_HOURS_MEAL'
        | 'OTHER_FOOD';
      costToEmployerPaise: Paise;
      recoveredFromEmployeePaise: Paise;
      qualifyingMealsCount: number;
    }
  | {
      kind: 'GIFT';
      ytdGiftValueBeforePaise: Paise;
      thisMonthGiftValuePaise: Paise;
      isCashOrCashConvertible?: boolean;
    }
  | {
      kind: 'LOAN';
      monthEndMaxOutstandingBalancePaise: Paise;
      /** SBI rate for the loan purpose on 1 April of the tax year as a decimal string, e.g. '0.09' for 9%. */
      sbiAnnualRate: string;
      interestPaidThisMonthPaise: Paise;
      aggregateLoanAmountPaise: Paise;
      isSpecifiedDiseaseMedicalLoan?: boolean;
      reimbursedByMedicalInsurancePaise?: Paise;
    }
  | {
      kind: 'CAR';
      ownership: 'EMPLOYER' | 'EMPLOYEE';
      isEv: boolean;
      engineCc: number;
      usage: 'OFFICIAL_ONLY_WITH_LOGS' | 'PRIVATE_ONLY_EMPLOYER_EXP' | 'MIXED';
      employerBearsRunningExpense: boolean;
      chauffeurProvided: boolean;
      monthlyRunningExpensePaise?: Paise;
      monthlyOfficialActualExpensePaise?: Paise;
    }
  | ({
      kind: 'ACCOMMODATION';
    } & {
      provider: 'GOVT' | 'OTHER_EMPLOYER';
      ownedByEmployer: boolean;
      govtLicenseFeePaise: Paise;
      population2011: number;
      leaseRentPaidByEmployerPaise: Paise;
      salaryForOccupiedPeriodPaise: Paise;
      salaryForFullTaxYearPaise: Paise;
      isHotel: boolean;
      isFurnished: boolean;
      furnitureCostPaise: Paise;
      furnitureHireChargesPaise: Paise;
      occupiedDaysInYear: number;
      occupiedOnTransferAtNewPlaceDays: number;
      rentRecoveredFromEmployeePaise: Paise;
    })
  | {
      kind: 'MOVABLE_ASSET_USE';
      assetKind: 'LAPTOP_COMPUTER' | 'TABLET' | 'MOBILE_PHONE' | 'OTHER_MOVABLE';
      assetCostPaise: Paise;
      monthlyRentPaidByEmployerPaise?: Paise;
      ownedByEmployer: boolean;
      recoveredFromEmployeePaise: Paise;
    }
  | {
      kind: 'MOVABLE_ASSET_TRANSFER';
      assetClass: 'COMPUTER_OR_ELECTRONIC' | 'MOTOR_CAR' | 'OTHER';
      actualCostToEmployerPaise: Paise;
      completedYearsUsedByEmployer: number;
      saleConsiderationPaidByEmployeePaise: Paise;
    }
  | {
      kind: 'ESOP';
      shares: number;
      exercisePricePerSharePaise: Paise;
      fmv: {
        listing: 'LISTED_ONE_EXCHANGE' | 'LISTED_MULTIPLE_EXCHANGES' | 'UNLISTED';
        exerciseDateIso: string;
        openPricePaise?: Paise;
        closePricePaise?: Paise;
        exchanges?: ReadonlyArray<{ openPricePaise: Paise; closePricePaise: Paise; volumeShares: number }>;
        priorTradingRecords?: ReadonlyArray<{ dateIso: string; exchangeId: string; closePricePaise: Paise; volumeShares: number }>;
        merchantBankerValuePaise?: Paise;
        merchantBankerValuationDateIso?: string;
      };
    };

/** Rule 278 LTA journey evidence item (exemption OLD regime only; fare caps supplied from pack/caller data). */
export interface LtaClaimInput {
  /** LTC amount included in salary for this claim (bounded by this so non-salary amounts are never exempted). */
  ltaComponentIncludedPaise: Paise;
  actualTravelCostIncurredPaise: Paise;
  journeyMode: 'AIR' | 'RAIL_CONNECTED_NON_AIR' | 'NO_RAIL_PUBLIC_TRANSPORT' | 'NO_RAIL_NO_PUBLIC_TRANSPORT';
  shortestRouteFareCapPaise: Paise;
  shortestDistanceKm?: number;
  journeysUsedInCurrentFourYearBlock: number;
  isCarryOverJourneyInFirstYearOfNextBlock?: boolean;
  calendarYearOfJourney: number;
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
  /** Legal character of an earning line (drives arrears character preservation). */
  wageCharacter?: WageCharacter;
  /** True for other-law statutory levy deductions (outside the s.18(3) cap). */
  statutoryDeduction?: boolean;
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
  /** Canonical hash encoding version (1 = legacy v1; 2 = default from engine 0.3.0) (F-09). */
  hashVersion?: 1 | 2;
  exceptions: PayrollException[];
}
