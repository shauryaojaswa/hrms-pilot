/**
 * Pure statutory compliance due-date engine — replaces hardcoded `1st + 6 / 1st + 14` in compliance.service.ts.
 * Every date computed from explicit statute/rule citation; state PT/LWF dates NEVER guessed (require pack dueDateSpec).
 */
import { addDaysIso, addWorkingDaysIso, formatIso } from './civil.js';

export interface ComplianceDueItemV2 {
  obligationType: string;
  formLabel: string;               // 'Form 138' / 'Form 24Q' / 'Form 130' / 'Form 123' / 'Form 39' / etc.
  sectionReference: string;
  dueDateIso: string | null;       // null ONLY for state-rule items lacking verified pack dueDateSpec (status flag explains)
  status: 'VERIFIED_STATUTE_RULE' | 'PACK_NOTE_SME_CONFIRM' | 'UNVERIFIED_NO_STATE_DUE_DATE_RULE';
  note: string;
}

function addMonthsToFirstDay(year: number, month1To12: number, deltaMonths: number): { y: number; m: number } {
  const total = year * 12 + (month1To12 - 1) + deltaMonths;
  return { y: Math.floor(total / 12), m: (total % 12) + 1 };
}

/**
 * Non-government employer statutory monthly obligations for a payroll period (startIso..endIso within one month).
 * Govt-deductor TDS rule optional via isGovernmentDeductor flag (Rule 218(1)).
 */
export function computeMonthlyStatutoryDueDates(args: {
  periodStartIso: string; // YYYY-MM-DD
  periodEndIso: string;
  isGovernmentDeductor?: boolean; // Rule 218(1): same day without challan, 7 days from month end with challan
  hasTdsDeduction: boolean;
  hasPfContribution: boolean;
  hasEsiContribution: boolean;
  grossSalaryWagesPayable: boolean;
}): ComplianceDueItemV2[] {
  const y = Number(args.periodStartIso.slice(0, 4));
  const m = Number(args.periodStartIso.slice(5, 7));
  const next = addMonthsToFirstDay(y, m, 1);
  const seventhNext = formatIso(next.y, next.m, 7);
  const fifteenthNext = formatIso(next.y, next.m, 15);
  const items: ComplianceDueItemV2[] = [];

  if (args.grossSalaryWagesPayable) {
    items.push({
      obligationType: 'WAGES_MONTHLY_PAYMENT',
      formLabel: 'Wage payment register / payslip',
      sectionReference: 'Code on Wages s.17(1)(iv) (before expiry of 7th day of succeeding month, subject to s.17(3)/(4))',
      dueDateIso: seventhNext,
      status: 'VERIFIED_STATUTE_RULE',
      note: 'Statute says "before the expiry of the seventh day" — operator payment on or before 7th; conservative internal pay-by date is 7th or earlier',
    });
  }

  if (args.hasTdsDeduction) {
    // Non-govt March deduction -> 30 April of same calendar year y (Rule 218(2)(a)); other months & govt challan -> 7th of next month (Rule 218(1)(b)).
    const exactDue = m === 3 && !args.isGovernmentDeductor ? `${y}-04-30` : seventhNext;
    items.push({
      obligationType: 'TDS_DEPOSIT_MONTHLY',
      formLabel: 'TDS challan (ITNS 281) deposit',
      sectionReference: args.isGovernmentDeductor ? 'Rule 218(1)(b)' : 'Rule 218(2)(a)-(b) IT Rules 2026',
      dueDateIso: exactDue,
      status: 'VERIFIED_STATUTE_RULE',
      note: m === 3 && !args.isGovernmentDeductor ? 'March non-govt TDS due on or before 30 April' : 'On or before 7 days from end of month (7th of next month) for non-govt',
    });
  }

  if (args.hasPfContribution) {
    items.push({
      obligationType: 'PF_ECR_REMITTANCE',
      formLabel: 'EPFO Re-ECR (Regular Return)',
      sectionReference: 'EPF Scheme / EPFO FAQ Q8 (15 Oct for Sept 2026 illustration); ESIC/EPFO monthly remittance by 15th',
      dueDateIso: fifteenthNext,
      status: 'VERIFIED_STATUTE_RULE',
      note: 'Remit by 15th of following month to avoid interest/damages; Re-ECR portal flow: Upload -> Approve -> Due Deposit Balance Summary -> Prepare Challan',
    });
  }

  if (args.hasEsiContribution) {
    items.push({
      obligationType: 'ESI_MONTHLY_REMITTANCE',
      formLabel: 'ESIC monthly contribution',
      sectionReference: 'ESIC FAQ #20 (15 days from end of month); Code on Social Security Chapter IV contribution rules',
      dueDateIso: fifteenthNext,
      status: 'PACK_NOTE_SME_CONFIRM',
      note: 'ESIC official FAQ #20 states 15 days; legacy ESI General Regulations Reg. 31 text prints 21 days (under repealed ESI Act) — SME confirm under CoSS 2026 rules; hrlance uses 15th',
    });
  }
  return items;
}

/** F&F wages due date under CoW s.17(2) — within TWO WORKING DAYS of removal/dismissal/retrenchment/resignation. */
export function computeFnfWageDueDateV2(args: {
  separationDateIso: string; // removal/dismissal/retrenchment/resignation effective date
  weeklyOffIsoWeekdays?: readonly number[]; // default [7] Sunday; pass employee roster weekly off days (or all possible off weekdays for conservative earliest date)
  holidayDatesIso?: readonly string[];      // holiday calendar for working-day computation — note holiday calendar completeness flag
  holidayCalendarComplete: boolean;
  otherLawTimeLimitIso?: string;            // s.17(3)/(4) specific notification / other law limit if applicable (SME input)
}): ComplianceDueItemV2 {
  const off = args.weeklyOffIsoWeekdays ?? [7];
  const statutory2Wd = addWorkingDaysIso(args.separationDateIso, 2, off, args.holidayDatesIso ?? []);
  if (args.otherLawTimeLimitIso) {
    // Use earlier of statutory and other-law limit only when explicitly notified; s.17(3) govt notification may extend — caller passes specific due date from notification
    return {
      obligationType: 'FNF_WAGE_PAYMENT',
      formLabel: 'Full & Final wage payment (separation dues)',
      sectionReference: 'CoW s.17(2) / s.17(3) specific notified limit',
      dueDateIso: args.otherLawTimeLimitIso,
      status: 'PACK_NOTE_SME_CONFIRM',
      note: `Specific other time limit supplied (s.17(3)/(4)); default 2-working-day date would be ${statutory2Wd}`,
    };
  }
  return {
    obligationType: 'FNF_WAGE_PAYMENT',
    formLabel: 'Full & Final wage payment (separation dues)',
    sectionReference: 'Code on Wages s.17(2) — within two working days',
    dueDateIso: statutory2Wd,
    status: args.holidayCalendarComplete ? 'VERIFIED_STATUTE_RULE' : 'PACK_NOTE_SME_CONFIRM',
    note: args.holidayCalendarComplete
      ? `2 working days after ${args.separationDateIso} excluding configured weekly offs and holidays`
      : 'Holiday calendar not marked complete — non-holiday working-day estimate; confirm state/local holiday calendar',
  };
}

export interface QuarterlyTdsReturnItemV2 {
  quarter: 1 | 2 | 3 | 4;
  formLabel: 'Form 138' | 'Form 24Q';
  sectionReference: string;
  periodFromIso: string;
  periodToIso: string;
  dueDateIso: string;
  annexures: string;
  utilityRoute: string;
  status: 'VERIFIED_STATUTE_RULE';
}

/** Quarterly TDS salary return calendar — FY 2026-27+ Form 138 (s.397(3)(b), Rule 219(4)), FY 2025-26- Form 24Q (s.200(3) 1961, Rule 31A). */
export function computeQuarterlyTdsDueDatesForFinancialYear(financialYearStartYear: number): QuarterlyTdsReturnItemV2[] {
  const y0 = financialYearStartYear;
  const ita2025 = y0 >= 2026;
  const formLabel = ita2025 ? 'Form 138' : 'Form 24Q';
  const base = ita2025
    ? 's.397(3)(b) ITA 2025, Rule 219(1),(4) IT Rules 2026'
    : 's.200(3) ITA 1961, Rule 31A (non-government deductor dates)';
  const utility = ita2025
    ? 'RPU 1.2 + FVU 1.2 (.fvu) or TRACES online statement preparation (portal-dependent; output UNVERIFIED)'
    : 'RPU 6.0 + FVU 9.5 (.fvu) for Form 24Q';
  return [
    { quarter: 1, formLabel, sectionReference: base, periodFromIso: `${y0}-04-01`, periodToIso: `${y0}-06-30`, dueDateIso: `${y0}-07-31`, annexures: ita2025 ? 'Annexure I' : 'As per Form 24Q Annexure I', utilityRoute: utility, status: 'VERIFIED_STATUTE_RULE' },
    { quarter: 2, formLabel, sectionReference: base, periodFromIso: `${y0}-07-01`, periodToIso: `${y0}-09-30`, dueDateIso: `${y0}-10-31`, annexures: ita2025 ? 'Annexure I' : 'As per Form 24Q Annexure I', utilityRoute: utility, status: 'VERIFIED_STATUTE_RULE' },
    { quarter: 3, formLabel, sectionReference: base, periodFromIso: `${y0}-10-01`, periodToIso: `${y0}-12-31`, dueDateIso: `${y0 + 1}-01-31`, annexures: ita2025 ? 'Annexure I' : 'As per Form 24Q Annexure I', utilityRoute: utility, status: 'VERIFIED_STATUTE_RULE' },
    { quarter: 4, formLabel, sectionReference: base, periodFromIso: `${y0 + 1}-01-01`, periodToIso: `${y0 + 1}-03-31`, dueDateIso: `${y0 + 1}-05-31`, annexures: ita2025 ? 'Annexure I + Annexure II (salary/deductions/exemptions details in Q4 per ITD fn-138 note; Annexure III only specified banks for specified senior citizens)' : 'Form 24Q Q4 annexures as prescribed (incl. salary details Annexure II in Form 138 only from TY 2026-27 — for 24Q follow RPU 6.0 format)', utilityRoute: utility, status: 'VERIFIED_STATUTE_RULE' },
  ];
}

/** Annual TDS certificates & perquisite statements (ITA 2025 from TY 2026-27; ITA 1961 for FY 2025-26). */
export function computeAnnualTdsStatementDates(taxYearStartYear: number): ComplianceDueItemV2[] {
  const fyStart = taxYearStartYear;
  const fyEnd = taxYearStartYear + 1;
  const ita2025 = fyStart >= 2026;
  return [
    {
      obligationType: 'TDS_CERTIFICATE_SALARY',
      formLabel: ita2025 ? 'Form 130 (replaces Form 16; legal certificate generated/downloaded from TRACES)' : 'Form 16',
      sectionReference: ita2025 ? 's.395(4)(b) ITA 2025, Rule 215(1) Sl. 1' : 's.203 ITA 1961, Rule 31',
      dueDateIso: `${fyEnd}-06-15`,
      status: 'VERIFIED_STATUTE_RULE',
      note: ita2025 ? '15 June of financial year immediately following tax year (Rule 215(1)). Locally rendered PDFs are unofficial computation sheets only.' : '15 June of following financial year (1961 Act) — TRACES-generated for Part A',
    },
    {
      obligationType: 'PERQUISITE_STATEMENT',
      formLabel: ita2025 ? 'Form 123 (replaces Form 12BA)' : 'Form 12BA',
      sectionReference: ita2025 ? 's.392(5)(a) ITA 2025, Rule 204(2), Form 123 FAQ Q6' : 's.192 ITA 1961, Rule 26A(2)',
      dueDateIso: `${fyEnd}-04-30`,
      status: 'VERIFIED_STATUTE_RULE',
      note: `Required only if salary > ₹1,50,000 for the tax year and perquisite value applies (Form 123 issued in addition to Form 130; due 30 April ${fyEnd} — Form 123 FAQ Q6). For salary <= ₹1,50,000 particulars go in ${ita2025 ? 'Form 130' : 'Form 16'} relevant columns (Rule 204(2)(a)).`,
    },
    {
      obligationType: 'ARREARS_RELIEF_FORM_INFO',
      formLabel: ita2025 ? 'Form 39 (employee online filing; replaces Form 10E)' : 'Form 10E',
      sectionReference: ita2025 ? 's.157(1) ITA 2025, Rule 73(3)-(4), Form 39 FAQ Q4/Q11' : 's.89 ITA 1961, Rule 21A',
      dueDateIso: `${fyEnd}-03-31`,
      status: 'PACK_NOTE_SME_CONFIRM',
      note: `Statutory outer filing limit = return due date under s.263(1)(c) (Rule 73(3)), NOT 31 March — 31 March ${fyEnd} is an INTERNAL pre-payroll-cutoff reminder so employee submits online Form 39 before final TDS of tax year; employer must not compute TDS credit without filed Form 39 particulars (FAQ Q4/Q6).`,
    },
  ];
}

export function addDaysPublic(iso: string, n: number): string { return addDaysIso(iso, n); }
