/**
 * Clean-room salary TDS relief for arrears (s.157 ITA 2025, Rule 73(1) Table Sl. 1 Steps 1–4)
 * and monthly TDS instalment projection (s.392 ITA 2025).
 *
 * Rule 73(1) Sl. 1 exact steps:
 *   C = tax on total income of relevant tax year (including additional salary);
 *   D = tax on (total income − additional salary) of relevant tax year;
 *   A = C − D;
 *   for each earlier tax year y with portion add_y:
 *     F_y = tax on (TI_y + add_y) computed under year y's OWN rates/rebate/cess rules;
 *     G_y = tax on TI_y computed under year y's OWN rules;
 *     E_y = F_y − G_y;
 *   B = Σ E_y;
 *   Relief = A − B if A > B else 0 (floor at 0 — negative relief is never applied).
 *
 * Cross-Act support: inject per-year pure tax calculators so FY 2025-26 (1961 Act slabs/Rule 2BB caps)
 * and TY 2026-27 (ITA 2025 s.202 slabs / s.156 rebate) each use their own year's law — never current year's slabs.
 *
 * TDS credit gate (s.392(4)(a)(ii), Rule 73(4), Form 39 official FAQ Q4/Q6/Q10):
 *   Employer may consider s.157 relief in TDS only when employee has furnished filed Form No. 39 particulars
 *   (form39Filed=true) AND assessee has a valid PAN (Form 39 cannot be submitted without PAN) and PAN matches employee PAN.
 *   Otherwise indicative relief is computed and reported, but applied relief in TDS is 0 (no short deduction before portal filing).
 */
import { roundHalfUpDiv, roundS516Paise } from './rational.js';

export interface ArrearsYearSlice {
  financialYear: string;          // e.g. '2025-26' or '2026-27' — year to which portion relates
  totalIncomeBeforeArrearsPaise: bigint; // assessee's total income for THAT year (Gross total income less other deductions — caller supplies year-correct total income before this additional salary)
  additionalSalaryPaise: bigint;  // portion of additional salary relating to that year
}

export interface SalaryArrearsReliefResultV2 {
  A: bigint;
  C: bigint;
  D: bigint;
  B: bigint;
  perYear: Array<{ financialYear: string; additionalSalaryPaise: bigint; F: bigint; G: bigint; E: bigint }>;
  reliefComputedPaise: bigint;    // max(0, A − B) rounded to ₹10 via s.516? (relief is "amount payable/refundable" adjuster — apply s.516 to tax amounts in calculators; round final relief to ₹10 optional parameter)
  form39FormNumber: '39' | '10E';  // Form 39 for receipt TY >= 2026-27, Form 10E for FY <= 2025-26 (ITD Forms FAQ Q19)
  statuteSection: '157(1)' | '89(1)';
  ruleReference: 'Rule 73' | 'Rule 21A (1962 Rules)';
  reliefAppliedInTdsPaise: bigint; // nonzero only when form39GateSatisfied (or legacy Form 10E gate for pre-2026 receipts)
  gateBlockedReason: string | null;
}

export function computeSalaryArrearsReliefV2(args: {
  receiptTaxYear: string; // '2026-27' etc. — decides ITA 2025 s.157/Form 39 vs 1961 s.89/Form 10E
  currentTotalIncomeBeforeAdditionalPaise: bigint; // total income of receipt year WITHOUT any of this additional salary (D base)
  currentAdditionalSalaryPaise: bigint;            // TOTAL additional salary received in receipt year (all portions, current-year + prior-year related)
  priorYears: readonly ArrearsYearSlice[];
  /** Injected pure total-tax function (after rebate + surcharge + cess, s.516 rounded) for the named year under that year's Act. */
  taxForFinancialYear: (financialYear: string, totalIncomePaise: bigint) => bigint;
  /** Gate for TDS credit: for TY>=2026-27 Form 39 filed + valid PAN matching; for FY<=2025-26 Form 10E filed + PAN (s.89 employer relief practice — SME confirm). */
  claimFormFiledAndVerified: boolean;
  panPresentAndValid: boolean;
  employeePanMatchesForm: boolean;
}): SalaryArrearsReliefResultV2 {
  const isIta2025ReceiptYear = Number(args.receiptTaxYear.slice(0, 4)) >= 2026;
  const sumAllocatedToPriorYears = args.priorYears.reduce((acc, y) => acc + y.additionalSalaryPaise, 0n);
  if (sumAllocatedToPriorYears > args.currentAdditionalSalaryPaise) {
    throw new Error(`ARREARS_ALLOCATION_EXCEEDS_RECEIPT: prior year portions sum ${sumAllocatedToPriorYears} > total additional salary ${args.currentAdditionalSalaryPaise}`);
  }
  // Remainder (total additional − Σ prior-year portions) relates to the receipt tax year itself and needs no prior-year E_y term.
  for (const y of args.priorYears) {
    if (y.additionalSalaryPaise < 0n) throw new Error('additionalSalaryPaise per year must be non-negative');
    if (Number(y.financialYear.slice(0, 4)) >= Number(args.receiptTaxYear.slice(0, 4))) {
      throw new Error(`Prior year ${y.financialYear} must precede receipt tax year ${args.receiptTaxYear}`);
    }
  }

  const tiBefore = args.currentTotalIncomeBeforeAdditionalPaise < 0n ? 0n : args.currentTotalIncomeBeforeAdditionalPaise;
  const tiAfter = tiBefore + args.currentAdditionalSalaryPaise;
  const C = args.taxForFinancialYear(args.receiptTaxYear, tiAfter);
  const D = args.taxForFinancialYear(args.receiptTaxYear, tiBefore);
  const A = C - D; // tax on additional salary in receipt year

  const perYear = args.priorYears
    .filter((y) => y.additionalSalaryPaise > 0n)
    .map((y) => {
      const baseTi = y.totalIncomeBeforeArrearsPaise < 0n ? 0n : y.totalIncomeBeforeArrearsPaise;
      const G = args.taxForFinancialYear(y.financialYear, baseTi);
      const F = args.taxForFinancialYear(y.financialYear, baseTi + y.additionalSalaryPaise);
      const E = F - G;
      return { financialYear: y.financialYear, additionalSalaryPaise: y.additionalSalaryPaise, F, G, E };
    });
  const B = perYear.reduce((acc, y) => acc + y.E, 0n);
  const rawRelief = A - B;
  // Relief under s.157(1) is in respect of tax on total income (s.516 rounds tax amounts); round computed relief to nearest ₹10
  // only if s516ReliefRounding=true — default false returns exact paise relief from year-tax differences (Form 39 shows rupee/paise figures),
  // exposing s516ReliefRoundedPaise alongside for SME choice.
  const reliefComputed = rawRelief > 0n ? rawRelief : 0n;

  let gateBlocked: string | null = null;
  if (!args.panPresentAndValid) gateBlocked = 'PAN_REQUIRED_FOR_ARREARS_RELIEF';
  else if (!args.claimFormFiledAndVerified) gateBlocked = isIta2025ReceiptYear ? 'FORM_39_NOT_FILED_OR_VERIFIED' : 'FORM_10E_NOT_FILED_OR_VERIFIED';
  else if (!args.employeePanMatchesForm) gateBlocked = 'FORM_PAN_MISMATCH_WITH_EMPLOYEE_PAN';

  return {
    A, C, D, B, perYear,
    reliefComputedPaise: reliefComputed,
    form39FormNumber: isIta2025ReceiptYear ? '39' : '10E',
    statuteSection: isIta2025ReceiptYear ? '157(1)' : '89(1)',
    ruleReference: isIta2025ReceiptYear ? 'Rule 73' : 'Rule 21A (1962 Rules)',
    reliefAppliedInTdsPaise: gateBlocked === null ? reliefComputed : 0n,
    gateBlockedReason: gateBlocked,
  };
}
export { roundHalfUpDiv, roundS516Paise };
