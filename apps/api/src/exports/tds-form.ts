/**
 * WHICH TDS-ON-SALARY FORM APPLIES TO A TAX YEAR.
 *
 * This is the ONE place in the codebase that knows the answer. The file the
 * API writes and the label the screen shows both come from here, so the two
 * can never name different forms.
 *
 * THE LAW, AS THIS REPO ALREADY KNOWS IT
 * (docs/INDIAN-HRMS-CONVENTIONS.md §3.2, source register [S15][S19][S20];
 *  docs/research/PRODUCT-RESEARCH-2026-12-17.md R5 and R6):
 *
 *   - Salary TDS moved to SECTION 392(1) of the INCOME-TAX ACT 2025 for tax
 *     year 2026-27, from 1 April 2026. FY 2025-26 stays under SECTION 192 of
 *     the Income-tax Act 1961. The portal supports both the old and the new
 *     format.
 *   - Under the 2025 Act, FORM 16 becomes FORM 130 and FORM 24Q becomes
 *     FORM 138.
 *   - From TY 2026-27 the statements use RPU 1.2 and FVU 1.2 for Forms
 *     138/140/144/143 (PRODUCT-RESEARCH R7).
 *
 * THE BOUNDARY, AND WHY IT IS DRAWN HERE
 *
 *   The Indian financial year runs April to March, so:
 *
 *     1 Apr 2025 - 31 Mar 2026  = FY 2025-26  = section 192  = Form 24Q
 *     1 Apr 2026 - 31 Mar 2027  = FY 2026-27  = section 392(1) = Form 138
 *
 *   A run belongs to the financial year of the period it PAYS, and that is the
 *   financial year of the period START (the repo's own rule - see
 *   `financialYearOf` and exports.service.ts, which derives the run's
 *   financial year from the period start the same way).
 *
 *   A period that CROSSES 1 April is the one honest exception: its
 *   deductions fall under two different sections, so no single form label can
 *   be right for the whole file. Such a period is labelled with the tax year
 *   of its START (the deductions before 1 April are the earlier year's) and
 *   the file says in its own header that it spans two financial years and has
 *   to be split before it can be filed.
 *
 * WHAT IS STILL OWED, AND IS NOT IMPLEMENTED HERE
 *
 *   The real Form 138 is a FIXED-WIDTH ASCII file with Annexure I (Q1-Q3) and
 *   Annexure I + Annexure II (Q4), amounts with 2 decimals and dates in
 *   ddmmyyyy, validated by FVU into a .fvu file
 *   (packages/payroll-engine/test/fixtures/compliance/form138_feed_note.txt).
 *   We do not produce that file and no FVU has ever been run against our
 *   output. So the export stays a DATA FEED and says so in its own header:
 *   it is not a return and it must not be filed. The feed carries the target
 *   format's conventions (2 decimals, ddmmyyyy) so that it is closer to the
 *   return than a feed with rupees and ISO dates - and it says plainly that
 *   the LAYOUT is still not the statutory one.
 */

/**
 * The first financial year under the Income-tax Act 2025 (1 April 2026).
 *
 * Everything at or after this financial year uses Form 138 and section 392(1);
 * everything before it uses Form 24Q and section 192.
 */
export const FIRST_FINANCIAL_YEAR_ITA_2025 = '2026-27';

/** The section and the Act, and the form they belong to. */
export interface TdsFormSpec {
  /** The form number as the statute names it: '24Q' or '138'. */
  readonly form: string;
  /** 'Form 24Q' or 'Form 138' - for a file header and for a screen. */
  readonly label: string;
  /** The section the salary TDS is deducted under: '192' or '392(1)'. */
  readonly section: string;
  /** The Act the section lives in. */
  readonly act: string;
  /** The financial year ('YYYY-YY') the spec applies to. */
  readonly financialYear: string;
  /** True when the Income-tax Act 2025 applies (FY 2026-27 onwards). */
  readonly incomeTaxAct2025: boolean;
  /** The stem of the file name: '24q' or '138'. */
  readonly fileStem: string;
}

/** A spec for a run, with what the period says about the boundary. */
export interface TdsPeriodForm extends TdsFormSpec {
  /**
   * True when the period crosses 1 April, so its deductions fall into two
   * financial years and one statement cannot cover both.
   */
  readonly spansTwoFinancialYears: boolean;
  /** The financial year of the period END (the start's when it does not cross). */
  readonly endFinancialYear: string;
}

/**
 * 'YYYY-MM-DD' → the Indian financial year ('YYYY-YY').
 *
 * April starts the financial year: a date in April to December belongs to the
 * year it is in, and a date in January to March belongs to the year before.
 *
 * A date that is not a date is REFUSED, not guessed: a wrong financial year
 * here is a wrongly labelled statutory file.
 */
export function financialYearOf(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`not an ISO date: ${date}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`not an ISO date: ${date}`);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

/**
 * The TDS form and section that apply in a financial year.
 *
 * FY 2026-27 and later: Form 138, section 392(1) of the Income-tax Act 2025.
 * FY 2025-26 and earlier: Form 24Q, section 192 of the Income-tax Act 1961.
 */
export function tdsFormForFinancialYear(financialYear: string): TdsFormSpec {
  const match = /^(\d{4})-\d{2}$/.exec(financialYear);
  if (!match) throw new Error(`not a financial year: ${financialYear}`);
  const startYear = Number(match[1]);
  const ita2025From = Number(FIRST_FINANCIAL_YEAR_ITA_2025.slice(0, 4));
  if (startYear >= ita2025From) {
    return {
      form: '138',
      label: 'Form 138',
      section: '392(1)',
      act: 'Income-tax Act 2025',
      financialYear,
      incomeTaxAct2025: true,
      fileStem: '138',
    };
  }
  return {
    form: '24Q',
    label: 'Form 24Q',
    section: '192',
    act: 'Income-tax Act 1961',
    financialYear,
    incomeTaxAct2025: false,
    fileStem: '24q',
  };
}

/**
 * The TDS form and section for a run's period.
 *
 * The DATES are the fact. `period.financialYear` is deliberately NOT used to
 * choose the form: the export service derives that string from these same
 * dates, and a label that disagreed with the dates of the run it belongs to
 * would be a label nobody could defend. (The payroll request carries a
 * financial year of its own, and it defaults to '2026-27' - see
 * payroll.service.ts - so trusting that string would label a FY 2025-26 run
 * as a Form 138 run.)
 */
export function tdsFormForPeriod(period: {
  periodStart: string;
  periodEnd: string;
  financialYear?: string;
}): TdsPeriodForm {
  const start = financialYearOf(period.periodStart);
  const end = financialYearOf(period.periodEnd);
  return {
    ...tdsFormForFinancialYear(start),
    spansTwoFinancialYears: start !== end,
    endFinancialYear: end,
  };
}
