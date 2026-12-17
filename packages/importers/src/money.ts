/**
 * Money in an imported file.
 *
 * A client's export states amounts in RUPEES ("24,000"), while the engine
 * works in paise. Getting this backwards is a hundredfold error that nobody
 * notices until an employee's tax is wrong: 50,000 rupees of declared rent
 * read as 50,000 paise is 500 rupees, and the HRA exemption collapses.
 *
 * So: a column whose HEADER says paise already holds paise; every other
 * money column holds rupees and is converted exactly - with BigInt string
 * arithmetic, never a float.
 */

/**
 * Rupees to paise, exactly. Null when the text is not an amount.
 *
 * "24000" -> "2400000", "24000.50" -> "2400050", "1,23,456.78" -> "12345678".
 */
export function rupeesToPaiseExact(raw: string): string | null {
  const cleaned = raw.replace(/[\s,]/g, '').replace(/^₹/, '').trim();
  if (!/^-?\d+(\.\d{1,2})?$/.test(cleaned)) return null;
  const negative = cleaned.startsWith('-');
  const unsigned = negative ? cleaned.slice(1) : cleaned;
  const [whole = '0', fraction = ''] = unsigned.split('.');
  const paise = BigInt(whole || '0') * 100n + BigInt((fraction + '00').slice(0, 2));
  return (negative ? -paise : paise).toString();
}

/** Is this column already in paise? The header says so. */
export function isPaiseColumn(header: string): boolean {
  const h = header.trim();
  // The schema spells it "paisa" (hra_monthly_rent_paisa,
  // previous_employer_income_paisa) while the code says "paise". Both are
  // accepted: a file that uses either spelling already holds paise.
  return /_pais[ae]$/i.test(h) || /Pais[ae]$/.test(h);
}

/** Is this text an integer paise string? */
export function isPaiseString(raw: string): boolean {
  return /^-?\d+$/.test(raw.trim());
}
