import { describe, expect, it } from 'vitest';
import Decimal from 'decimal.js';
import { toJsonSafe } from '../../src/common/serialize.js';

describe('serialize', () => {
  it('bigint to decimal string at top level', () => {
    expect(toJsonSafe(123n)).toBe('123');
  });
  it('bigint nested and in arrays', () => {
    expect(toJsonSafe({ a: 456n, b: [789n, { c: 1n }] })).toEqual({ a: '456', b: ['789', { c: '1' }] });
  });
  it('Date to ISO string', () => {
    const d = new Date('2026-01-15T10:00:00.000Z');
    expect(toJsonSafe(d)).toBe('2026-01-15T10:00:00.000Z');
  });
  it('plain objects/arrays preserved', () => {
    expect(toJsonSafe({ x: 1, y: 's', z: [true, null] })).toEqual({ x: 1, y: 's', z: [true, null] });
  });
  it('NaN/Infinity to string', () => {
    expect(toJsonSafe(NaN)).toBe('NaN');
    expect(toJsonSafe(Infinity)).toBe('Infinity');
    expect(toJsonSafe(-Infinity)).toBe('-Infinity');
  });
  it('decimal.js duck-type to JSON/string form', () => {
    const dec = new Decimal('123.45');
    const out = toJsonSafe(dec);
    expect(typeof out === 'string' || (typeof out === 'object' && out !== null)).toBe(true);
    // Accept either toJSON result or String form
    const str = typeof out === 'string' ? out : JSON.stringify(out);
    expect(str).toContain('123.45');
  });
});
