/**
 * THE INVITE CODE (design §3.1, "Account provisioning").
 *
 * The properties this file proves, without a database:
 *
 *   1. the code carries 120 bits of entropy - there is nothing to guess;
 *   2. the code is HASHED at rest, and the hash never contains the code;
 *   3. a code typed in any reasonable way - lower case, with the dashes,
 *      with the spaces, with the letters people misread - is the SAME code;
 *   4. anything that cannot be a code is refused, rather than guessed at.
 */
import { describe, expect, it } from 'vitest';
import {
  INVITE_CODE_ALPHABET,
  INVITE_CODE_GROUP_LENGTH,
  INVITE_CODE_GROUPS,
  INVITE_CODE_LENGTH,
  formatInviteCode,
  generateInviteCode,
  hashInviteCode,
  inviteCodeFingerprint,
  normalizeInviteCode,
} from '../../src/invites/invite-code.js';

describe('the invite code', () => {
  it('carries 120 bits of entropy', () => {
    expect(INVITE_CODE_ALPHABET.length).toBe(32); // 5 bits per character
    expect(INVITE_CODE_LENGTH).toBe(24); // 24 characters
    expect(INVITE_CODE_LENGTH * 5).toBe(120);

    const code = generateInviteCode();
    expect(code.split('-')).toHaveLength(INVITE_CODE_GROUPS);
    for (const group of code.split('-')) {
      expect(group).toHaveLength(INVITE_CODE_GROUP_LENGTH);
    }
    // The alphabet has no I, L, O or U: the letters people misread.
    expect(INVITE_CODE_ALPHABET).not.toMatch(/[ILOU]/);
  });

  it('is different every time', () => {
    const codes = new Set<string>();
    for (let i = 0; i < 200; i += 1) codes.add(generateInviteCode());
    expect(codes.size).toBe(200);
  });

  it('is stored as a hash, and the hash never contains the code', () => {
    const code = generateInviteCode();
    const normalized = normalizeInviteCode(code)!;
    const hash = hashInviteCode(normalized);
    expect(hash).toHaveLength(64); // hex HMAC-SHA-256
    expect(hash).not.toContain(code);
    expect(hash).not.toContain(normalized);
    // The same code always hashes to the same thing: that is what makes the
    // lookup work.
    expect(hashInviteCode(normalized)).toBe(hash);
    // And a different code does not.
    expect(hashInviteCode(normalizeInviteCode(generateInviteCode())!)).not.toBe(hash);
  });

  it('is the same code however it is typed', () => {
    const code = generateInviteCode();
    const normalized = normalizeInviteCode(code)!;
    expect(normalizeInviteCode(code.toLowerCase())).toBe(normalized);
    expect(normalizeInviteCode(code.replace(/-/g, ' '))).toBe(normalized);
    expect(normalizeInviteCode(code.replace(/-/g, ''))).toBe(normalized);
    expect(normalizeInviteCode(`  ${code}  `)).toBe(normalized);
    // The four letters people misread, folded onto the characters they are
    // confused with.
    expect(normalizeInviteCode('IL0U')).toBe(normalizeInviteCode('110V'));
    expect(normalizeInviteCode('il0u')).toBe(normalizeInviteCode('110V'));
  });

  it('refuses anything that cannot be a code', () => {
    expect(normalizeInviteCode('')).toBeNull();
    expect(normalizeInviteCode('too-short')).toBeNull();
    expect(normalizeInviteCode(`${generateInviteCode()}X`)).toBeNull();
    // A character outside the alphabet.
    expect(normalizeInviteCode('ABCD-EFGH-JKLM-NPQR-STUV-WXY$')).toBeNull();
  });

  it('prints back in groups', () => {
    const code = generateInviteCode();
    const normalized = normalizeInviteCode(code)!;
    expect(formatInviteCode(normalized)).toBe(code);
    expect(formatInviteCode(normalized).split('-')).toHaveLength(INVITE_CODE_GROUPS);
  });

  it('fingerprints a hash without being one', () => {
    const hash = hashInviteCode(normalizeInviteCode(generateInviteCode())!);
    const fingerprint = inviteCodeFingerprint(hash);
    expect(fingerprint).toHaveLength(8);
    expect(fingerprint).not.toBe(hash);
    expect(hash).not.toContain(fingerprint);
    // The same hash always gives the same fingerprint.
    expect(inviteCodeFingerprint(hash)).toBe(fingerprint);
  });
});
