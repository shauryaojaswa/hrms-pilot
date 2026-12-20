/**
 * IFSC validation against the RBI-derived directory.
 *
 * An IFSC that merely LOOKS like one (`^[A-Z]{4}0[A-Z0-9]{6}$`) can name a
 * branch that does not exist, and a salary file carrying such a code is
 * rejected by the bank AFTER the payroll is locked - the worst possible
 * moment to find out. So the shape check is followed by a lookup in the
 * directory of real branches.
 *
 * THE DATASET. `data/IFSC.json` is the release asset of razorpay/ifsc
 * (MIT), which is derived from the RBI's NEFT/RTGS IFSC lists and the NPCI
 * NACH member lists. It is bundled with the product: a payslip run must not
 * depend on a download, and a payroll that cannot validate an IFSC because a
 * website is down is a payroll that cannot pay.
 *
 * THE FORMAT. The release file is compact: the keys are the four-letter bank
 * codes and the values are the branch parts, a number when the branch is a
 * plain number (`1` means `000001`) and a string when it is not (`0000SC`).
 * The full code is the bank, a zero and the branch: `HDFC` + `0` + `0001234`
 * is `HDFC0001234`.
 */
import directory from './data/IFSC.json';

/** The shape of an IFSC: four letters, a zero and six alphanumerics. */
export const IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;

/** Where the bundled directory came from. */
export const IFSC_DIRECTORY_SOURCE = 'razorpay/ifsc v2.0.62 (MIT)';

type Directory = Record<string, Array<number | string>>;

const banks = directory as unknown as Directory;

/** The branch parts of one bank, decoded once and kept. */
const branchesByBank = new Map<string, Set<string>>();

function branchesOf(bank: string): Set<string> {
  const cached = branchesByBank.get(bank);
  if (cached) return cached;
  const list = banks[bank] ?? [];
  const branches = new Set<string>();
  for (const entry of list) {
    branches.add(typeof entry === 'number' ? String(entry).padStart(6, '0') : entry);
  }
  branchesByBank.set(bank, branches);
  return branches;
}

/** Normalise what a person or a file typed. */
export function normalizeIfsc(code: unknown): string {
  return String(code ?? '').trim().toUpperCase();
}

export interface IfscEntry {
  /** The normalised IFSC. */
  code: string;
  /** The four-letter bank code. */
  bank: string;
  /** The six-character branch part. */
  branch: string;
}

/**
 * The directory entry of an IFSC, or null when there is none.
 *
 * A malformed code has no entry: the shape is checked first, because
 * `HDFC0999999` and `HDFC0000000` are both well-formed and both unknown,
 * and a caller must be able to tell them apart.
 */
export function lookupIfsc(code: unknown): IfscEntry | null {
  const normalized = normalizeIfsc(code);
  if (!IFSC_PATTERN.test(normalized)) return null;
  const bank = normalized.slice(0, 4);
  const branch = normalized.slice(5);
  if (!branchesOf(bank).has(branch)) return null;
  return { code: normalized, bank, branch };
}

export type IfscValidation =
  | { ok: true; code: string; bank: string; branch: string }
  | {
      ok: false;
      code: string;
      /** MALFORMED: the shape is wrong. UNKNOWN: the shape is right, the branch is not. */
      reason: 'MALFORMED' | 'UNKNOWN';
      /** The bank code, when the shape was good enough to read one. */
      bank?: string;
      message: string;
    };

/**
 * Validate an IFSC.
 *
 * The regex comes FIRST: a code that cannot be an IFSC is rejected before
 * the directory is consulted, so the message names the shape and not a
 * branch. A well-formed code that is not in the directory is rejected as
 * UNKNOWN, naming the bank - the operator then knows whether to fix the
 * branch or to look for a different bank.
 */
export function validateIfsc(code: unknown): IfscValidation {
  const normalized = normalizeIfsc(code);
  if (!IFSC_PATTERN.test(normalized)) {
    return {
      ok: false,
      code: normalized,
      reason: 'MALFORMED',
      message: 'ifsc must look like HDFC0001234',
    };
  }
  const bank = normalized.slice(0, 4);
  const branch = normalized.slice(5);
  if (!branchesOf(bank).has(branch)) {
    return {
      ok: false,
      code: normalized,
      reason: 'UNKNOWN',
      bank,
      message: `ifsc ${normalized} is not a branch of ${bank} in the RBI IFSC directory`,
    };
  }
  return { ok: true, code: normalized, bank, branch };
}

/** What the bundled directory holds, for the docs and the tests. */
export const IFSC_DIRECTORY = {
  source: IFSC_DIRECTORY_SOURCE,
  banks: Object.keys(banks).length,
  codes: Object.values(banks).reduce((total, list) => total + list.length, 0),
} as const;
