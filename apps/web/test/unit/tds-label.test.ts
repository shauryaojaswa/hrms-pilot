/**
 * THE LABEL IN THE EXPORTS MENU.
 *
 * The menu used to say "24Q" whatever the year was. Since 1 April 2026 the
 * salary TDS statement is Form 138 under section 392(1) of the Income-tax Act
 * 2025, and a menu that names the wrong form sends a CA to the wrong return.
 *
 * The web app CANNOT import the API (they are separate builds, and the web
 * image must not carry the API's code), so the rule is not written here: the
 * API decides it (apps/api/src/exports/tds-form.ts) and the run carries the
 * answer. This test imports the API's rule to prove that the label the
 * screen shows IS the label the server believes in, for both sides of the
 * boundary.
 */
import { describe, expect, it } from 'vitest';
import { tdsFormForFinancialYear } from '../../../api/src/exports/tds-form.js';
import { tdsExportLabel } from '../../src/app/payroll/_components/tds-label.js';

describe('the TDS export label in the menu', () => {
  it('names Form 24Q for FY 2025-26 and earlier', () => {
    expect(tdsExportLabel(tdsFormForFinancialYear('2024-25'))).toBe('Form 24Q');
    expect(tdsExportLabel(tdsFormForFinancialYear('2025-26'))).toBe('Form 24Q');
  });

  it('names Form 138 from FY 2026-27', () => {
    expect(tdsExportLabel(tdsFormForFinancialYear('2026-27'))).toBe('Form 138');
    expect(tdsExportLabel(tdsFormForFinancialYear('2027-28'))).toBe('Form 138');
  });

  it('never names a form the server has not said', () => {
    // No run, an old API, a failed load: the menu says what it knows, and
    // what it knows is not a form number.
    expect(tdsExportLabel(undefined)).toBe('TDS statement');
    expect(tdsExportLabel(null)).toBe('TDS statement');
    expect(tdsExportLabel({})).toBe('TDS statement');
  });

  it('falls back to the form number when the server sends only that', () => {
    expect(tdsExportLabel({ form: '138' })).toBe('Form 138');
    expect(tdsExportLabel({ form: '24Q' })).toBe('Form 24Q');
  });
});
