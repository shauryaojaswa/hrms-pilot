/**
 * THE EMPLOYEE INVITE CODE (design §3.1, "Account provisioning").
 *
 * WHAT THIS IS
 *
 * A one-time credential that lets an employee make their own account, without
 * the employer having to sit with them while they do it, and without the
 * employee being able to CHOOSE which employee record they land on.
 *
 * THE PROPERTIES, AND WHY EACH ONE IS HERE
 *
 *   120 bits of entropy   The code is 15 random bytes from the CSPRNG,
 *                         written in Crockford base32. There is no dictionary
 *                         to attack and nothing to guess: 2^120 attempts is
 *                         not a brute force, it is a rounding error.
 *
 *   shown once            The administrator sees the code once, at the moment
 *                         it is issued, and sends it to the employee over a
 *                         channel the employer controls. The row NEVER holds
 *                         it.
 *
 *   hashed at rest        The row holds a keyed HMAC-SHA-256 of the code. A
 *                         dump of the table therefore does not hand out live
 *                         credentials, and the key never leaves the server.
 *
 *   bound to one employee The row names ONE employee of ONE tenant, with a
 *   and one tenant        composite foreign key. A code can never be
 *                         redeemed against another tenant's record.
 *
 *   expires               An invite that never expires is a standing key.
 *
 *   single use            The redemption is a conditional UPDATE
 *                         (`WHERE status = 'PENDING'`), so two racing
 *                         redemptions cannot both win.
 *
 *   never in a URL        The employee types the code into a form. It is
 *                         attached to the pending sign-in request as a HASH,
 *                         server side. A code in a URL is a bearer credential
 *                         that travels through logs, referrers and history.
 *
 * THE ALPHABET
 *
 * Crockford base32: the digits and the letters, without I, L, O and U. Those
 * four are the ones people misread when a code is read aloud or copied from a
 * printout, and a code that is misread must fail loudly rather than resolve
 * to a different invite. The normaliser still ACCEPTS them (I and L as 1, O
 * as 0, U as V), because a code typed with them is the same code - but the
 * generator never produces one.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { loadIdentifierEncryptionKey } from '../common/crypto.js';

/** Crockford base32: the digits and the letters, minus I, L, O and U. */
export const INVITE_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/** How many characters are in a group of the printed code. */
export const INVITE_CODE_GROUP_LENGTH = 4;

/** How many groups the printed code has. */
export const INVITE_CODE_GROUPS = 6;

/** 6 groups of 4 characters: 24 characters, 120 bits. */
export const INVITE_CODE_LENGTH = INVITE_CODE_GROUP_LENGTH * INVITE_CODE_GROUPS;

/** The random bytes behind the code: 15 bytes is exactly 120 bits. */
const RANDOM_BYTES = 15;

/**
 * The label the hash is domain-separated with.
 *
 * The key is the server-side identifier key that production already requires
 * (`HRMS_IDENTIFIER_ENCRYPTION_KEY`), derived with this label - exactly the
 * way `documents/identifier-match.ts` derives its match key. No new secret
 * is introduced, so the deployed environment contract does not change, and a
 * missing key in production is still fatal at start-up.
 */
const HASH_LABEL = 'employee-invite-code:v1';

/** The bytes of the hashing key. */
function hashingKey(): Buffer {
  return createHash('sha256')
    .update(Buffer.concat([loadIdentifierEncryptionKey(), Buffer.from(HASH_LABEL, 'utf8')]))
    .digest();
}

/** Base32 of the given bytes, without padding, using the alphabet above. */
function base32(bytes: Buffer): string {
  let value = 0;
  let bits = 0;
  let out = '';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += INVITE_CODE_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += INVITE_CODE_ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/**
 * A new invite code.
 *
 * 120 bits of CSPRNG entropy, printed in six groups of four so that a person
 * can read it out over a phone and type it without losing their place.
 */
export function generateInviteCode(): string {
  const chars = base32(randomBytes(RANDOM_BYTES));
  const groups: string[] = [];
  for (let i = 0; i < INVITE_CODE_GROUPS; i += 1) {
    groups.push(chars.slice(i * INVITE_CODE_GROUP_LENGTH, (i + 1) * INVITE_CODE_GROUP_LENGTH));
  }
  return groups.join('-');
}

/**
 * The canonical form of a typed code, or null when it cannot be one.
 *
 * Upper case, no separators, and the four misread letters folded onto the
 * characters they are confused with. A code that contains anything else - a
 * character outside the alphabet, or the wrong number of characters - is not a
 * code, and the caller must treat it as invalid rather than guess.
 */
export function normalizeInviteCode(raw: string): string | null {
  const text = String(raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/[^0-9A-Z]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0')
    .replace(/U/g, 'V');
  if (text.length !== INVITE_CODE_LENGTH) return null;
  for (const char of text) {
    if (!INVITE_CODE_ALPHABET.includes(char)) return null;
  }
  return text;
}

/** The printed form of a canonical code: six groups of four. */
export function formatInviteCode(normalized: string): string {
  const groups: string[] = [];
  for (let i = 0; i < INVITE_CODE_GROUPS; i += 1) {
    groups.push(
      normalized.slice(i * INVITE_CODE_GROUP_LENGTH, (i + 1) * INVITE_CODE_GROUP_LENGTH),
    );
  }
  return groups.join('-');
}

/**
 * The keyed hash of a canonical code.
 *
 * The row stores this and never the code. The hash is NOT a bearer
 * credential: the API hashes what the caller types, so presenting the hash
 * itself would be hashed again and would not match.
 */
export function hashInviteCode(normalized: string): string {
  return createHmac('sha256', hashingKey()).update(normalized, 'utf8').digest('hex');
}

/**
 * A short, non-reversible fingerprint of a hash, for logs.
 *
 * The hash is the credential the narrow tenant lookup takes, so it must not
 * be logged. The fingerprint says "the same code was tried again" without
 * being enough to try it.
 */
export function inviteCodeFingerprint(codeHash: string): string {
  return createHash('sha256').update(String(codeHash ?? ''), 'utf8').digest('hex').slice(0, 8);
}
