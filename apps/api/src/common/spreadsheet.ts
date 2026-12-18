import { ValidationError } from './validation.js';

/**
 * Text that ends up in a spreadsheet must not be able to BE one.
 *
 * A cell whose first character is `=` (or `+`, `-`, `@`) is a FORMULA in
 * Excel, LibreOffice and Google Sheets - not text. An employee's name is free
 * text, so a name like `=HYPERLINK("http://evil","click")` in the ECR file
 * becomes a live link the moment a payroll manager opens it in Excel, and a
 * payroll manager's machine is exactly where that link should never run.
 *
 * The rule is enforced where the value is WRITTEN, not where it is exported.
 * Refusing it at the boundary means:
 *
 *   - no export can ever carry a formula, in any format, ever; and
 *   - no legitimate name is silently mangled on its way to a statutory
 *     portal, which would be a worse outcome than the attack it prevents.
 *
 * A name that legitimately begins with one of these characters is refused
 * with an explanation, not silently rewritten. In an Indian payroll, no
 * person's name begins with `=`, `+`, `@` or `-`.
 */

/** The characters a spreadsheet treats as the start of a formula. */
const FORMULA_START = /^[=+\-@\t\r]/;

/**
 * Refuses a value that a spreadsheet would evaluate.
 *
 * `field` names the field in the message, because "invalid" without a field
 * is how a person onboards 200 employees and cannot tell which one was
 * refused.
 */
export function assertSpreadsheetSafeText(value: unknown, field: string): void {
  if (value === null || value === undefined) return;
  if (typeof value !== 'string') return;
  const trimmed = value.trim();
  if (trimmed.length === 0) return;
  if (FORMULA_START.test(trimmed)) {
    throw new ValidationError(
      `${field} must not begin with ${describeFirstCharacter(trimmed)}: a spreadsheet would read it as a formula rather than as text`,
    );
  }
}

function describeFirstCharacter(value: string): string {
  const c = value[0]!;
  if (c === '\t') return 'a tab';
  if (c === '\r') return 'a carriage return';
  return `"${c}"`;
}

/** True when the value would be read as a formula. */
export function isSpreadsheetFormula(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && FORMULA_START.test(trimmed);
}
