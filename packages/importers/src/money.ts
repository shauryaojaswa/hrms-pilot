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

/**
 * A money cell, read.
 *
 * The salary importer reads one cell of a salary sheet and has to say, in
 * one line, what it found: an amount (in paise, exactly), nothing at all,
 * or a cell it will not read. A cell that holds a formula, a cell with more
 * than two decimals, a cell with a negative amount and a cell that is not an
 * amount at all are four different problems, and the operator needs to be
 * told which one it is - but never the cell's own text, because a salary is
 * not a secret but an error message ends up in a log file.
 */
export interface ParsedMoney {
  /** The amount in paise, exactly. Null when there is no amount. */
  paise: string | null;
  status: 'OK' | 'EMPTY' | 'INVALID';
  /** A fixed machine code. Never the cell's own text. */
  code: string | null;
}

const MONEY_PRECISION = 'MONEY_PRECISION';
const MONEY_FORMULA = 'MONEY_FORMULA';
const MONEY_FORMAT = 'MONEY_FORMAT';
const MONEY_NEGATIVE = 'MONEY_NEGATIVE';

/** A plain amount: whole rupees and at most two decimals. */
const AMOUNT = /^(\d+)(?:\.(\d{1,2}))?$/;

/** An amount with more decimals than a rupee can carry. */
const TOO_MANY_DECIMALS = /^\d+\.\d{3,}$/;

/**
 * Read a money cell.
 *
 * The amount is converted to paise with BigInt string arithmetic, never
 * with a float: a float loses a paisa on a large amount, and a salary that
 * is a paisa short is a salary that is wrong.
 */
export function parseMoneyCell(cell: unknown): ParsedMoney {
  if (cell === null || cell === undefined) return { paise: null, status: 'EMPTY', code: null };

  if (typeof cell === 'number') return moneyFromNumber(cell);

  if (typeof cell === 'string') return moneyFromText(cell);

  return { paise: null, status: 'INVALID', code: MONEY_FORMAT };
}

/**
 * A number in a cell.
 *
 * A number with more than two decimals is not money - it is a number that
 * went through a formula and came back with noise - and it is reported as
 * such rather than rounded into a salary nobody agreed to.
 */
function moneyFromNumber(value: number): ParsedMoney {
  if (!Number.isFinite(value)) return { paise: null, status: 'INVALID', code: MONEY_FORMAT };
  if (value < 0) return { paise: null, status: 'INVALID', code: MONEY_NEGATIVE };

  // The exact decimal form of the number, when it has one.
  const exact = decimalToPaise(String(value));
  if (exact !== null) return { paise: exact, status: 'OK', code: null };

  // A number that came out of a computation carries noise in its last
  // digits ("0.30000000000000004"). It is accepted only when it is a
  // hundredth of a rupee to within a hair.
  const scaled = value * 100;
  if (!Number.isFinite(scaled) || Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    return { paise: null, status: 'INVALID', code: MONEY_PRECISION };
  }
  return { paise: BigInt(Math.round(scaled)).toString(), status: 'OK', code: null };
}

/**
 * A text in a cell.
 *
 * A salary is written in every shape a person writes it: "24,000",
 * "1,23,456.78", "Rs 24,000", "₹24000". All of them are read. A cell that
 * holds a FORMULA is not read: the file says what the formula said last
 * time it was opened, and the importer cannot know what it says now.
 */
function moneyFromText(raw: string): ParsedMoney {
  const text = raw.trim();
  if (text === '') return { paise: null, status: 'EMPTY', code: null };

  // A formula, or something that looks like one.
  if (text.startsWith('=') || text.startsWith('+') || text.startsWith('@')) {
    return { paise: null, status: 'INVALID', code: MONEY_FORMULA };
  }
  if (text.startsWith('-') && !/^-\d/.test(text)) {
    return { paise: null, status: 'INVALID', code: MONEY_FORMULA };
  }

  const cleaned = stripDecorations(text);
  if (cleaned === '') return { paise: null, status: 'INVALID', code: MONEY_FORMAT };

  if (cleaned.startsWith('-')) return { paise: null, status: 'INVALID', code: MONEY_NEGATIVE };

  if (TOO_MANY_DECIMALS.test(cleaned)) {
    return { paise: null, status: 'INVALID', code: MONEY_PRECISION };
  }

  const paise = decimalToPaise(cleaned);
  if (paise === null) return { paise: null, status: 'INVALID', code: MONEY_FORMAT };

  return { paise, status: 'OK', code: null };
}

/**
 * The currency symbol, the grouping and the spaces of an amount, removed.
 *
 * The commas go whatever grouping they are in - "1,23,456.78" is Indian
 * grouping and "123,456.78" is western - because the amount is the digits,
 * and the grouping is how one person wrote them down.
 */
function stripDecorations(text: string): string {
  return text
    .trim()
    .replace(/^(?:inr|rs\.?|₹)\s*/i, '')
    .replace(/\s*(?:inr|rs\.?|₹)\s*$/i, '')
    .replace(/[\s,]/g, '');
}

/**
 * Rupees to paise, exactly, from a decimal string.
 *
 * "24000.50" -> "2400050". Null when the text is not an amount.
 */
function decimalToPaise(text: string): string | null {
  const match = AMOUNT.exec(text);
  if (!match) return null;
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').padEnd(2, '0');
  return (BigInt(whole) * 100n + BigInt(fraction)).toString();
}
