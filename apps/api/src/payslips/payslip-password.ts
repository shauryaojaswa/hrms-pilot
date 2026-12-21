/**
 * The password that opens a protected payslip.
 *
 * WHERE THE PASSWORD COMES FROM, AND WHY
 *
 * The password is DERIVED, not chosen and not stored:
 *
 *   password = base32(HMAC-SHA256(appKey, "hrms/payslip-password/v1|<tenant>|<employee>"))
 *
 * The four options this product could have taken, and what each of them
 * costs, are worth writing down, because the choice is the whole design:
 *
 *   • THE LAST FOUR DIGITS OF THE PAN. The convention several Indian payroll
 *     products use, and the obvious one: the employee already knows it, and
 *     nothing has to be stored. It is rejected here. Four digits is ten
 *     thousand candidates, and a PDF password is not a lock against a patient
 *     attacker: the file can be taken off the phone and attacked offline, at
 *     no cost to the attacker, until the password is found. It also puts a
 *     secret next to the document it protects - the employee, their PAN and
 *     their payslip all travel together - so the password stops being a
 *     secret at all.
 *
 *   • A TENANT-WIDE PASSWORD. One secret for every employee of the employer.
 *     Rejected: every employee who knows it can open every other employee's
 *     payslip, so one leak exposes the whole payroll, and the blast radius of
 *     a shared secret is the size of the company.
 *
 *   • A ONE-TIME CODE PER PAYSLIP. Rejected: a payslip is a durable
 *     artefact. The employee opens it again next month, on another device, and
 *     prints it for a bank; a code that expires cannot be the password of a
 *     document that has to stay readable.
 *
 *   • A PASSWORD THE EMPLOYEE CHOOSES. The closest thing to what a person
 *     expects, and the thing this product does NOT do, for one reason: it
 *     has to be stored, and a stored password has to be either a hash - which
 *     cannot be recovered, so a forgotten password means a reset and the
 *     employee is locked out of their own payslips until somebody resets it -
 *     or a reversible secret, which is a worse thing to keep than a derived
 *     one. A derived password has neither problem: it is not stored at all,
 *     it is recovered by deriving it again, and it cannot be chosen badly.
 *
 * So the password is derived, and the employee is TOLD it: the self-service
 * portal shows it, next to the download, and the employee never has to guess
 * and never has to ask. The trade-offs that come with a derived password are
 * named here rather than discovered later:
 *
 *   • The employee cannot choose it, and therefore cannot choose a weak one.
 *     That is the point: eighty bits of HMAC output, not four digits.
 *   • The employee cannot rotate it. If it leaks - and it can, because the
 *     portal shows it - it stays the same until the key it is derived from
 *     changes. Rotating it means changing the application key, which is a
 *     deliberate act and not a self-service one.
 *   • The password follows the key. Rotating `HRMS_IDENTIFIER_ENCRYPTION_KEY`
 *     changes every payslip password, and the payslip PDFs that were
 *     downloaded with the old one stop opening. The key is in Secrets Manager
 *     and is not rotated casually, but the consequence is stated here so it is
 *     a decision and not a surprise.
 *
 * THE KEY. The application's existing secret - the one that encrypts the
 * statutory identifiers at rest - is used, with the label above separating
 * the two uses so that neither can be derived from the other. It is NOT a new
 * environment variable: the deployed service already has this key, it is
 * already required in production, and adding a second secret would mean the
 * running service could not start with it. One key, two labels.
 *
 * THE OWNER PASSWORD. A second derivation, the server's alone: it opens the
 * document without the restrictions the employee is under, and it is never
 * shown to anyone and never leaves the server.
 */
import { createHmac } from 'node:crypto';
import { loadIdentifierEncryptionKey } from '../common/crypto.js';

/**
 * Crockford's base32: the digits and the letters, without I, L, O and U, so a
 * password read off a screen and typed on a phone keyboard cannot be
 * misread. The dashes are there for the same reason.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** How many characters each group of the password has. */
const GROUP_LENGTH = 4;
/** How many groups the password has. */
const GROUPS = 4;

/** The label of the employee's own password. */
const USER_LABEL = 'hrms/payslip-password/v1';
/** The label of the owner's password. */
const OWNER_LABEL = 'hrms/payslip-owner/v1';

/** Ten bytes of HMAC output is eighty bits: sixteen base32 characters. */
const OUTPUT_BYTES = 10;

function base32(bytes: Buffer): string {
  let value = 0;
  let bits = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

function derive(label: string, tenantId: string, employeeId: string): string {
  const key = loadIdentifierEncryptionKey();
  const digest = createHmac('sha256', key)
    .update(`${label}|${tenantId}|${employeeId}`, 'utf8')
    .digest()
    .subarray(0, OUTPUT_BYTES);
  const characters = base32(digest);
  const groups: string[] = [];
  for (let index = 0; index < GROUPS; index += 1) {
    groups.push(characters.slice(index * GROUP_LENGTH, (index + 1) * GROUP_LENGTH));
  }
  return groups.join('-');
}

/**
 * The password the employee types to open their own payslip PDF.
 *
 * It is stable for the life of the employment: the same employee of the same
 * employer always gets the same password, so the employee learns it once and
 * every month's payslip opens with it.
 */
export function derivePayslipPassword(tenantId: string, employeeId: string): string {
  return derive(USER_LABEL, tenantId, employeeId);
}

/**
 * The owner's password: the server's alone.
 *
 * It opens the document without the restrictions the employee is under, and
 * it is never shown to anyone and never leaves the server.
 */
export function derivePayslipOwnerPassword(tenantId: string, employeeId: string): string {
  return derive(OWNER_LABEL, tenantId, employeeId);
}
