/**
 * THE ADMINISTRATOR'S ONBOARDING CHECKLIST (master prompt B1, pattern P-7).
 *
 * A plain module with no React in it, so every rule below can be pinned by a
 * test without a browser.
 *
 * WHAT THIS MODULE IS FOR
 *
 * The checklist has five parts - the documents, the salary, the bank
 * account, the statutory identifiers and the offer letter - and every one of
 * them has a REAL state that the API already knows. This module turns those
 * answers into one row each, with the state in words, the reason behind it,
 * and the owner who has to act.
 *
 * THE RULES
 *
 *   1. a row says what the API said, and nothing more: a document that is on
 *      file is on file and NOT verified, and the row says both;
 *   2. no row invents a count. "2 of 5" is only ever printed when the API
 *      carried both numbers;
 *   3. a missing thing names the person who has to act, and the resolver
 *      that fixes it;
 *   4. an override is never silent: it is its own row, in its own words,
 *      with the name of the person who granted it.
 */
import { formatDate } from '@/lib/format';
import { rupeesWhole } from '@/lib/format';

/** The states a checklist row can be in. */
export type ChecklistState =
  | 'ON_FILE'
  | 'ASSIGNED'
  | 'ACTIVE'
  | 'RECORDED'
  | 'ACCEPTED'
  | 'PENDING_APPROVAL'
  | 'WAITING'
  | 'MISSING';

export interface ChecklistRow {
  /** A stable key for the row. */
  key: string;
  /** The section the row belongs to. */
  section: string;
  /** The item, in words. */
  item: string;
  /** Who has to act next. */
  owner: string;
  state: ChecklistState;
  /** The state, in words. */
  stateLabel: string;
  /** Why the state is what it is. */
  reason: string;
  /** True when the employer cannot do without it. */
  required?: boolean;
  /** Where the item is fixed, when there is a screen for it. */
  href?: string;
  /** The action, when the screen has one. */
  action?: string;
}

/**
 * The document types the vault accepts, in the words a person uses.
 *
 * The API's vocabulary is a closed list of enums
 * (`AADHAAR`, `MARKSHEET_10`, ...), and a human surface never prints one.
 */
export const DOCUMENT_TYPE_LABELS: Record<string, string> = {
  AADHAAR: 'Aadhaar',
  PAN: 'PAN',
  MARKSHEET_10: 'Class 10 marksheet',
  MARKSHEET_12: 'Class 12 marksheet',
  BANK_PROOF: 'Bank proof',
  ADDRESS_PROOF: 'Address proof',
  PASSPORT_PHOTO: 'Passport-size photograph',
  QUALIFICATION_OTHER: 'Other qualification',
  EXPERIENCE_LETTER: 'Experience letter',
};

/** The document type, in words. */
export function documentTypeLabel(type: string | null | undefined): string {
  const key = String(type ?? '');
  return (
    DOCUMENT_TYPE_LABELS[key] ??
    (key.replace(/_/g, ' ').trim().charAt(0).toUpperCase() + key.replace(/_/g, ' ').trim().slice(1))
  );
}

/** A document the employee has on file. */
export interface ChecklistDocument {
  documentType: string;
  label: string;
  required: boolean;
  status: 'ON_FILE' | 'MISSING';
  verificationLabel: string | null;
  uploadedAt: string | null;
  identifierMasked: string | null;
}

/**
 * The documents rows.
 *
 * A document that is on file is on file - and NOT verified, because no
 * licensed provider is connected. The row carries both facts, in the vault's
 * own words.
 */
export function documentRows(
  requirements: Array<{ documentType: string; label: string; required: boolean }>,
  onFile: Map<string, { verificationLabel: string | null }>,
  resolveHref: string,
): ChecklistRow[] {
  return requirements.map((requirement) => {
    const document = onFile.get(requirement.documentType);
    const base = {
      key: `document:${requirement.documentType}`,
      section: 'Documents',
      item: requirement.required ? requirement.label : `${requirement.label} (optional)`,
      owner: 'Employee',
      required: requirement.required,
      href: resolveHref,
      action: 'Open the documents',
    };
    if (!document) {
      return {
        ...base,
        state: 'MISSING' as ChecklistState,
        stateLabel: 'Not uploaded',
        reason: requirement.required
          ? 'Your employer asked for this and it is not on file.'
          : 'Optional - not on file.',
      };
    }
    return {
      ...base,
      state: 'ON_FILE' as ChecklistState,
      stateLabel: 'On file',
      reason: document.verificationLabel
        ? `On file. ${document.verificationLabel}.`
        : 'On file.',
    };
  });
}

/** A salary version, as the API returns it. */
export interface ChecklistSalaryVersion {
  id: string;
  ctcPaise: string;
  validFrom: string | null;
  validTo: string | null;
}

/**
 * The salary row.
 *
 * The payroll refuses to run without a salary version, so a missing one is
 * not a detail: the row says so.
 */
export function salaryRow(
  versions: ChecklistSalaryVersion[],
  resolveHref: string,
): ChecklistRow {
  const current = versions[0] ?? null;
  if (!current) {
    return {
      key: 'salary',
      section: 'Payroll and bank',
      item: 'Salary assigned',
      owner: 'HR',
      state: 'MISSING',
      stateLabel: 'No salary assigned',
      reason: 'Payroll refuses to run for an employee with no salary version.',
      href: resolveHref,
      action: 'Assign the salary',
    };
  }
  return {
    key: 'salary',
    section: 'Payroll and bank',
    item: 'Salary assigned',
    owner: 'HR',
    state: 'ASSIGNED',
    stateLabel: 'Salary assigned',
    reason:
      `Effective from ${formatDate(current.validFrom)}` +
      (current.validTo ? ` to ${formatDate(current.validTo)}` : '') +
      `. Cost to company ${rupeesWhole(current.ctcPaise)} a year.`,
    href: resolveHref,
    action: 'Open the salary',
  };
}

/** A bank account, as the API returns it (already masked). */
export interface ChecklistBankAccount {
  id: string;
  accountNumberMasked: string;
  ifsc: string;
  bankName?: string;
  isPrimary: boolean;
  status: string;
}

/**
 * The bank account row.
 *
 * The maker-checker is the point of the row: an account that is waiting for
 * approval is NOT a salary destination yet, and the row says that it needs
 * a second person.
 */
export function bankRow(
  accounts: ChecklistBankAccount[],
  resolveHref: string,
): ChecklistRow {
  const base = {
    key: 'bank',
    section: 'Payroll and bank',
    item: 'Bank account',
    href: resolveHref,
    action: 'Open the employee record',
  };
  if (accounts.length === 0) {
    return {
      ...base,
      owner: 'Employee',
      state: 'MISSING',
      stateLabel: 'No bank account',
      reason: 'Payroll cannot pay this employee without a bank account.',
    };
  }
  const pending = accounts.find((account) => account.status === 'PENDING_APPROVAL');
  if (pending) {
    return {
      ...base,
      owner: 'A second approver',
      state: 'PENDING_APPROVAL',
      stateLabel: 'Waiting for approval',
      reason:
        `${pending.accountNumberMasked} · ${pending.ifsc} was added and has to be approved by a ` +
        'second person before it can be paid to.',
    };
  }
  const active = accounts.find((account) => account.status === 'ACTIVE' && account.isPrimary)
    ?? accounts.find((account) => account.status === 'ACTIVE')
    ?? accounts[0]!;
  return {
    ...base,
    owner: 'HR',
    state: 'ACTIVE',
    stateLabel: 'Active',
    reason: `${active.accountNumberMasked} · ${active.ifsc}${active.isPrimary ? ' · primary' : ''}.`,
  };
}

/**
 * The statutory identifier rows.
 *
 * Four identifiers, four rows. The value is shown MASKED - the checklist is
 * a status screen, not a place to print a person's identifiers.
 */
export function statutoryRows(
  identifiers: { pan?: string; uan?: string; esicIpNumber?: string; aadhaarRef?: string },
  resolveHref: string,
): ChecklistRow[] {
  const rows: Array<{ key: string; item: string; value?: string }> = [
    { key: 'pan', item: 'PAN', value: identifiers.pan },
    { key: 'uan', item: 'UAN (PF)', value: identifiers.uan },
    { key: 'esic', item: 'ESIC IP number', value: identifiers.esicIpNumber },
    { key: 'aadhaar', item: 'Aadhaar reference', value: identifiers.aadhaarRef },
  ];
  return rows.map((row) => ({
    key: `statutory:${row.key}`,
    section: 'Statutory identifiers',
    item: row.item,
    owner: 'Employee',
    state: row.value ? ('RECORDED' as ChecklistState) : ('MISSING' as ChecklistState),
    stateLabel: row.value ? 'Recorded' : 'Not recorded',
    reason: row.value
      ? `On the employee record (${maskIdentifierTail(row.value)}).`
      : 'Not on the employee record. Statutory filings that need it will be short.',
    href: resolveHref,
    action: 'Open the employee record',
  }));
}

/**
 * An identifier, masked to its last four characters.
 *
 * The checklist says whether an identifier is on file; it does not print it.
 */
export function maskIdentifierTail(value: string): string {
  const text = String(value ?? '').trim();
  if (text.length === 0) return '—';
  if (text.length <= 4) return '•'.repeat(text.length);
  return `${'•'.repeat(Math.min(text.length - 4, 8))}${text.slice(-4)}`;
}

/** A letter, as the API returns it. */
export interface ChecklistLetter {
  id: string;
  kind: string;
  status: string;
  letterNumber: string | null;
  generatedAt: string | null;
  acceptedAt: string | null;
}

/**
 * The offer letter row.
 *
 * "Generated" is not "accepted": the letter waits for the employee, and the
 * row says which of the two it is. An acceptance is not a digital signature,
 * and the row says that too.
 */
export function letterRow(
  letters: ChecklistLetter[],
  resolveHref?: string,
  action = 'Open Offer Letter tab',
): ChecklistRow {
  const base = {
    key: 'offer-letter',
    section: 'Offer letter',
    item: 'Offer letter',
    owner: 'HR',
    ...(resolveHref ? { href: resolveHref, action } : {}),
  };
  const letter = letters[0] ?? null;
  if (!letter) {
    return {
      ...base,
      state: 'MISSING',
      stateLabel: 'Not generated',
      reason: 'The offer letter is generated from the employee\u2019s own salary version.',
    };
  }
  if (letter.status === 'ACKNOWLEDGED') {
    return {
      ...base,
      state: 'ACCEPTED',
      stateLabel: 'Accepted',
      reason: `Accepted on ${formatDate(letter.acceptedAt)}. An acceptance is not a digital signature.`,
    };
  }
  if (letter.status === 'ESIGNED') {
    return {
      ...base,
      state: 'WAITING',
      stateLabel: 'Waiting for the employee',
      reason:
        'Generated and electronically signed with a tamper-evident record - which is not a ' +
        'digital signature. The employee still has to accept it.',
    };
  }
  return {
    ...base,
    state: 'WAITING',
    stateLabel: 'Waiting for the employee',
    reason: `Generated on ${formatDate(letter.generatedAt)}. The employee has to accept it.`,
  };
}

/**
 * The sections, in the order the checklist reads.
 */
export function checklistSections(rows: ChecklistRow[]): string[] {
  const sections: string[] = [];
  for (const row of rows) {
    if (!sections.includes(row.section)) sections.push(row.section);
  }
  return sections;
}

/**
 * The progress line.
 *
 * A count of what is done - and a count of nothing is not a success, so the
 * caller decides the tone, not this function.
 */
export function checklistProgress(rows: ChecklistRow[]): { done: number; total: number } {
  const settled: ChecklistState[] = ['ON_FILE', 'ASSIGNED', 'ACTIVE', 'RECORDED', 'ACCEPTED'];
  return {
    done: rows.filter((row) => settled.includes(row.state)).length,
    total: rows.length,
  };
}
