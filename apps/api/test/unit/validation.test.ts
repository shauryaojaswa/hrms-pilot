import { describe, expect, it } from 'vitest';
import { ValidationError, isUuid, isDateString, requireUuidArray, requireDate, requireObject } from '../../src/common/validation.js';

describe('validation', () => {
  describe('isUuid', () => {
    it('valid v4-style uuid true', () => {
      expect(isUuid('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
      expect(isUuid('123e4567-e89b-12d3-a456-426614174000')).toBe(true);
    });
    it('not-a-uuid false', () => {
      expect(isUuid('not-a-uuid')).toBe(false);
      expect(isUuid(123)).toBe(false);
      expect(isUuid(null)).toBe(false);
    });
  });

  describe('isDateString', () => {
    it('real calendar dates true', () => {
      expect(isDateString('2026-01-15')).toBe(true);
      expect(isDateString('2024-02-29')).toBe(true);
    });
    it('invalid dates false', () => {
      expect(isDateString('2026-02-30')).toBe(false);
      expect(isDateString('2026-13-01')).toBe(false);
      expect(isDateString('26-11-01')).toBe(false);
    });
  });

  describe('requireUuidArray', () => {
    it('throws on empty array', () => {
      expect(() => requireUuidArray([], 'ids')).toThrow(ValidationError);
    });
    it('throws on non-uuid entry', () => {
      expect(() => requireUuidArray(['not-a-uuid'], 'ids')).toThrow(ValidationError);
    });
    it('throws on >5000 entries', () => {
      const arr = Array.from({ length: 5001 }, () => '550e8400-e29b-41d4-a716-446655440000');
      expect(() => requireUuidArray(arr, 'ids')).toThrow(ValidationError);
    });
    it('returns array on valid input', () => {
      const arr = ['550e8400-e29b-41d4-a716-446655440000'];
      expect(requireUuidArray(arr, 'ids')).toEqual(arr);
    });
  });

  describe('requireDate', () => {
    it('returns valid date', () => {
      expect(requireDate('2026-01-15', 'd')).toBe('2026-01-15');
    });
    it('throws on invalid', () => {
      expect(() => requireDate('2026-02-30', 'd')).toThrow(ValidationError);
    });
  });

  describe('requireObject', () => {
    it('returns object', () => {
      const o = { a: 1 };
      expect(requireObject(o, 'o')).toBe(o);
    });
    it('throws on null/array/primitive', () => {
      expect(() => requireObject(null, 'o')).toThrow(ValidationError);
      expect(() => requireObject([1, 2], 'o')).toThrow(ValidationError);
      expect(() => requireObject('str', 'o')).toThrow(ValidationError);
    });
  });
});
