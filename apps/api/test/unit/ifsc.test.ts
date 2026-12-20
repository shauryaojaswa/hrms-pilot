/**
 * IFSC validation against the bundled RBI-derived directory.
 */
import { describe, expect, it } from 'vitest';
import {
  IFSC_DIRECTORY,
  IFSC_PATTERN,
  lookupIfsc,
  normalizeIfsc,
  validateIfsc,
} from '../../src/common/ifsc.js';

describe('the bundled directory', () => {
  it('is the razorpay/ifsc release asset', () => {
    expect(IFSC_DIRECTORY.source).toContain('razorpay/ifsc');
    expect(IFSC_DIRECTORY.banks).toBeGreaterThan(200);
    expect(IFSC_DIRECTORY.codes).toBeGreaterThan(100000);
  });

  it('knows the branches of the big banks', () => {
    // Real codes, taken from the directory itself.
    expect(lookupIfsc('HDFC0001234')).not.toBeNull();
    expect(lookupIfsc('SBIN0000001')).not.toBeNull();
    expect(lookupIfsc('ICIC0001234')).not.toBeNull();
  });

  it('reads a branch that is not a plain number', () => {
    // Some banks carry alphanumeric branches; the compact release file
    // stores those as strings.
    expect(lookupIfsc('AANB0000001')).not.toBeNull();
    expect(lookupIfsc('AANB00000SC')).not.toBeNull();
  });
});

describe('validateIfsc', () => {
  it('rejects a malformed code with the shape, before the directory', () => {
    for (const malformed of ['HDFC123', 'HDFC00012345', 'HDC0001234', 'HDFC000123!', '']) {
      const check = validateIfsc(malformed);
      expect(check.ok).toBe(false);
      if (check.ok) throw new Error('unreachable');
      expect(check.reason).toBe('MALFORMED');
      expect(check.message).toBe('ifsc must look like HDFC0001234');
    }
  });

  it('rejects a well-formed code that names no branch', () => {
    const check = validateIfsc('HDFC0000000');
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error('unreachable');
    expect(check.reason).toBe('UNKNOWN');
    expect(check.bank).toBe('HDFC');
    expect(check.message).toContain('HDFC');
    expect(check.message).toContain('not a branch');
  });

  it('rejects a code of a bank that does not exist', () => {
    const check = validateIfsc('ZZZZ0000001');
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error('unreachable');
    expect(check.reason).toBe('UNKNOWN');
  });

  it('accepts a code that is in the directory', () => {
    const check = validateIfsc('HDFC0001234');
    expect(check.ok).toBe(true);
    if (!check.ok) throw new Error('unreachable');
    expect(check.code).toBe('HDFC0001234');
    expect(check.bank).toBe('HDFC');
    expect(check.branch).toBe('001234');
  });

  it('normalises what a person typed', () => {
    expect(normalizeIfsc('  hdfc0001234 ')).toBe('HDFC0001234');
    const check = validateIfsc(' hdfc0001234 ');
    expect(check.ok).toBe(true);
  });

  it('keeps the shape check first: a malformed code is never reported as unknown', () => {
    const check = validateIfsc('HDFC');
    expect(check.ok).toBe(false);
    if (check.ok) throw new Error('unreachable');
    expect(check.reason).toBe('MALFORMED');
    expect(check.bank).toBeUndefined();
  });
});

describe('lookupIfsc', () => {
  it('returns the bank and the branch of a known code', () => {
    expect(lookupIfsc('HDFC0001234')).toEqual({
      code: 'HDFC0001234',
      bank: 'HDFC',
      branch: '001234',
    });
  });

  it('returns null for a code that is not in the directory', () => {
    expect(lookupIfsc('HDFC0000000')).toBeNull();
    expect(lookupIfsc('nonsense')).toBeNull();
  });
});

describe('the shape of an IFSC', () => {
  it('is four letters, a zero and six alphanumerics', () => {
    expect(IFSC_PATTERN.test('HDFC0001234')).toBe(true);
    expect(IFSC_PATTERN.test('HDFC000123')).toBe(false);
    expect(IFSC_PATTERN.test('HDFC00012345')).toBe(false);
  });
});
