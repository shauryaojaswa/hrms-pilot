/**
 * The label of the TDS-on-salary export in the exports menu.
 *
 * The form is NOT a constant. It follows the tax year of the run: Form 24Q
 * under section 192 for FY 2025-26 and earlier, Form 138 under section 392(1)
 * of the Income-tax Act 2025 from FY 2026-27 (1 April 2026).
 *
 * The rule is NOT written here. It lives in the API
 * (apps/api/src/exports/tds-form.ts) and the run carries the answer
 * (`run.tdsForm`), so the screen and the file the API writes can never name
 * different forms - and a screen cannot name a form the server does not
 * believe in.
 */

/** What the API says about the TDS statement of a run. */
export interface TdsFormSummary {
  /** The form number as the statute names it: '24Q' or '138'. */
  form?: string;
  /** 'Form 24Q' or 'Form 138'. */
  label?: string;
  /** The section the salary TDS is deducted under: '192' or '392(1)'. */
  section?: string;
  /** The financial year the form applies to ('YYYY-YY'). */
  financialYear?: string;
}

/**
 * The name of the form for the menu.
 *
 * The number the statute uses, with the word "Form" in front of it: 'Form
 * 24Q' or 'Form 138'. When the server has not said (an older API, a run that
 * failed to load), this says what is true and nothing more - 'TDS statement'.
 * A wrong form number is worse than no form number.
 */
export function tdsExportLabel(form: TdsFormSummary | null | undefined): string {
  const label = typeof form?.label === 'string' ? form.label.trim() : '';
  if (label !== '') return label;
  const number = typeof form?.form === 'string' ? form.form.trim() : '';
  if (number !== '') return `Form ${number}`;
  return 'TDS statement';
}

/**
 * What the menu says under the TDS entry.
 *
 * The feed is not a return and it has never been validated by FVU, and the
 * screen has to say so where the user will see it before the download starts.
 */
export const TDS_EXPORT_NOTE = 'data feed - not FVU-validated, not fileable';
