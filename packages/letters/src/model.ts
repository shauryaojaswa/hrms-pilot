/**
 * THE OFFER LETTER'S CONTENT.
 *
 * A letter is a RECORD, not a rendering: what the employer offered, to whom,
 * for how much, and on what terms. The PDF is a rendering of this content and
 * the signature covers THIS content - so the content is what is stored, what
 * is hashed, and what an auditor reads.
 *
 * WHY A STRUCTURED CONTENT AND NOT A TEMPLATE WITH HOLES
 *
 * The design (§3.3) asks for a structured template with named sections and
 * placeholders, never raw HTML from the tenant. This module is the other
 * half of that: the CONTENT of a letter is a structure with a closed shape,
 * so the renderer has nothing to interpret and the digest has nothing
 * ambiguous in it. A tenant's template changes the words; it never changes
 * what a rupee means.
 *
 * MONEY IS PAISE, AND IT IS A STRING HERE
 *
 * A letter is stored in `jsonb` and hashed. A bigint cannot be serialised
 * into JSON without a lossless convention, and this repository's convention
 * is a decimal string: "6000000" is six million paise, and nothing else.
 * The renderer converts back to a bigint at the last moment.
 */
import { createHash } from 'node:crypto';

/** The kinds of document this package renders. */
export type LetterKind = 'OFFER';

/** One line of the compensation table. */
export interface OfferLetterLine {
  /** The salary structure's own code. */
  code: string;
  /** The salary structure's own label. */
  label: string;
  /** EARNING, DEDUCTION or EMPLOYER - the structure's own kind. */
  kind: string;
  /** The monthly amount, in paise, as a decimal string. */
  amountPaise: string;
}

/** The employer. */
export interface OfferLetterCompany {
  name: string;
  addressLines: string[];
  gstin?: string;
  pan?: string;
}

/** The employee the letter is for. */
export interface OfferLetterEmployee {
  employeeCode: string;
  fullName: string;
  designation?: string;
  department?: string;
  location?: string;
  dateOfJoining?: string;
}

/**
 * The compensation, as the salary version states it.
 *
 * These are NOT hand-typed numbers: they are the effective salary version's
 * own figures, read from the database at the moment the letter is issued
 * (design §3.3).
 */
export interface OfferLetterSalary {
  /** The salary version the letter was derived from. */
  versionId: string;
  /** The structure's name. */
  structureName: string;
  /** The date the version takes effect. */
  validFrom: string;
  /** The annual cost to company, in paise, as a decimal string. */
  annualCtcPaise: string;
  /** The monthly lines, in the structure's own order. */
  monthly: OfferLetterLine[];
}

/** The whole content of a letter. */
export interface OfferLetterContent {
  kind: LetterKind;
  letterNumber: string;
  issuedOn: string;
  company: OfferLetterCompany;
  employee: OfferLetterEmployee;
  salary: OfferLetterSalary;
  terms: string[];
}

/**
 * A canonical JSON serialisation.
 *
 * Object keys are sorted and the output has no whitespace, so the same
 * content always produces the same text - which is what makes the digest a
 * fact about the content and not about the order a map happened to iterate.
 */
export function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
}

/**
 * The digest of the letter's CONTENT.
 *
 * This is what the signature covers: the substance of the letter, and not its
 * bytes. It is computed from the content, so it can be recomputed at any
 * time from the stored content - which is what makes the signature
 * VERIFIABLE rather than merely present.
 */
export function contentDigest(content: OfferLetterContent): string {
  return createHash('sha256').update(canonicalJson(content), 'utf8').digest('hex');
}

/** The total of a set of lines, in paise. */
export function sumLines(lines: readonly OfferLetterLine[]): bigint {
  return lines.reduce((total, line) => total + BigInt(line.amountPaise), 0n);
}

/** The lines of one kind, in the order they were given. */
export function linesOfKind(
  lines: readonly OfferLetterLine[],
  kind: string,
): OfferLetterLine[] {
  return lines.filter((line) => line.kind === kind);
}

/** A paise string, or a refusal if it is not one. */
export function paiseOf(value: string): bigint {
  const text = String(value ?? '').trim();
  if (!/^-?\d+$/.test(text)) {
    throw new Error(`not a paise amount: '${value}'`);
  }
  return BigInt(text);
}
