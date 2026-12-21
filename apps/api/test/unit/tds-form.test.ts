/**
 * WHICH FORM, WHICH SECTION - THE TAX-YEAR RULE.
 *
 * The salary TDS statement changed its name and its section on 1 April 2026:
 * Form 24Q under section 192 became Form 138 under section 392(1) of the
 * Income-tax Act 2025 (docs/INDIAN-HRMS-CONVENTIONS.md §3.2 [S15][S19][S20];
 * docs/research/PRODUCT-RESEARCH-2026-12-17.md R5/R6).
 *
 * A file that names the wrong form is a filing that is refused, or worse, one
 * that is accepted for the wrong section - so the rule is pinned here, on both
 * sides of the boundary.
 */
import { describe, expect, it } from 'vitest';
import {
  FIRST_FINANCIAL_YEAR_ITA_2025,
  financialYearOf,
  tdsFormForFinancialYear,
  tdsFormForPeriod,
} from '../../src/exports/tds-form.js';

describe('the financial year of a date', () => {
  it('runs from April to March', () => {
    expect(financialYearOf('2025-04-01')).toBe('2025-26');
    expect(financialYearOf('2026-03-31')).toBe('2025-26');
    expect(financialYearOf('2026-04-01')).toBe('2026-27');
    expect(financialYearOf('2027-03-31')).toBe('2026-27');
  });

  it('refuses a date that is not a date', () => {
    expect(() => financialYearOf('2026-13-01')).toThrow();
    expect(() => financialYearOf('not-a-date')).toThrow();
  });
});

describe('the TDS form and section of a financial year', () => {
  it('is Form 24Q under section 192 for FY 2025-26 and earlier', () => {
    for (const year of ['2023-24', '2024-25', '2025-26']) {
      const spec = tdsFormForFinancialYear(year);
      expect(spec.form).toBe('24Q');
      expect(spec.label).toBe('Form 24Q');
      expect(spec.section).toBe('192');
      expect(spec.act).toBe('Income-tax Act 1961');
      expect(spec.incomeTaxAct2025).toBe(false);
      expect(spec.fileStem).toBe('24q');
    }
  });

  it('is Form 138 under section 392(1) of the Income-tax Act 2025 from FY 2026-27', () => {
    for (const year of ['2026-27', '2027-28', '2030-31']) {
      const spec = tdsFormForFinancialYear(year);
      expect(spec.form).toBe('138');
      expect(spec.label).toBe('Form 138');
      expect(spec.section).toBe('392(1)');
      expect(spec.act).toBe('Income-tax Act 2025');
      expect(spec.incomeTaxAct2025).toBe(true);
      expect(spec.fileStem).toBe('138');
    }
  });

  it('turns on the first financial year under the 2025 Act', () => {
    expect(FIRST_FINANCIAL_YEAR_ITA_2025).toBe('2026-27');
    expect(tdsFormForFinancialYear('2025-26').incomeTaxAct2025).toBe(false);
    expect(tdsFormForFinancialYear('2026-27').incomeTaxAct2025).toBe(true);
  });

  it('refuses a financial year that is not one', () => {
    expect(() => tdsFormForFinancialYear('2026')).toThrow();
    expect(() => tdsFormForFinancialYear('FY 2026-27')).toThrow();
  });
});

describe('the TDS form of a run', () => {
  it('follows the financial year of the period it pays', () => {
    // March 2026 is still FY 2025-26: section 192, Form 24Q.
    const march = tdsFormForPeriod({ periodStart: '2026-03-01', periodEnd: '2026-03-31' });
    expect(march.form).toBe('24Q');
    expect(march.section).toBe('192');
    expect(march.financialYear).toBe('2025-26');
    expect(march.spansTwoFinancialYears).toBe(false);

    // April 2026 is the first month of FY 2026-27: section 392(1), Form 138.
    const april = tdsFormForPeriod({ periodStart: '2026-04-01', periodEnd: '2026-04-30' });
    expect(april.form).toBe('138');
    expect(april.section).toBe('392(1)');
    expect(april.financialYear).toBe('2026-27');
    expect(april.spansTwoFinancialYears).toBe(false);
  });

  it('uses the DATES, not the financial year the caller carries', () => {
    // The payroll request carries a financial year of its own and it defaults
    // to '2026-27' (payroll.service.ts), so a label that trusted it would
    // call a FY 2025-26 run a Form 138 run.
    const spec = tdsFormForPeriod({
      periodStart: '2025-06-01',
      periodEnd: '2025-06-30',
      financialYear: '2026-27',
    });
    expect(spec.form).toBe('24Q');
    expect(spec.section).toBe('192');
    expect(spec.financialYear).toBe('2025-26');
  });

  it('says so when the period crosses 1 April', () => {
    const straddling = tdsFormForPeriod({
      periodStart: '2026-03-25',
      periodEnd: '2026-04-24',
    });
    // The deductions before 1 April are the earlier tax year's, so that is
    // the label - and the file says that it spans two.
    expect(straddling.form).toBe('24Q');
    expect(straddling.section).toBe('192');
    expect(straddling.financialYear).toBe('2025-26');
    expect(straddling.endFinancialYear).toBe('2026-27');
    expect(straddling.spansTwoFinancialYears).toBe(true);
  });
});
