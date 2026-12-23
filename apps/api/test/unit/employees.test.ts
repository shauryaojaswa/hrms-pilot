import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../src/common/validation.js';
import {
  isPaiseString,
  maskAccountNumber,
  filterStatutoryFlags,
  validateComponentDef,
  validateSalaryVersionBody,
} from '../../src/employees/employees.validation.js';
import { isStateCode, isShiftTime } from '../../src/reference/reference.validation.js';

describe('employees validation', () => {
  it('isPaiseString accepts integer paise strings', () => {
    expect(isPaiseString('2400000')).toBe(true);
    expect(isPaiseString('-100')).toBe(true);
    expect(isPaiseString('1.5')).toBe(false);
    expect(isPaiseString(123)).toBe(false);
  });

  it('maskAccountNumber masks all but last 4', () => {
    expect(maskAccountNumber('1234567890')).toBe('****7890');
  });

  it('filterStatutoryFlags keeps documented keys only', () => {
    const out = filterStatutoryFlags({ pf: true, foo: 'bar', esi: false });
    expect(out).toEqual({ pf: true, esi: false });
  });

  it('validateComponentDef rejects bad rounding', () => {
    expect(() => validateComponentDef({ code: 'B', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'NOPE', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' })).toThrow(ValidationError);
  });

  it('validateComponentDef requires formula for FORMULA source', () => {
    expect(() => validateComponentDef({ code: 'B', name: 'Basic', kind: 'EARNING', source: 'FORMULA', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' })).toThrow(ValidationError);
  });

  it('validateComponentDef accepts LEAVE_ENCASHMENT as a wage character', () => {
    // Encashment of leave is not wages (Payment of Wages Act, s.2(y)), so the
    // engine knows the character and the API must accept it too.
    const out = validateComponentDef({ code: 'LEAVE_ENCASHMENT', name: 'Leave Encashment', kind: 'EARNING', source: 'FORMULA', formula: 'LEAVE_ENCASHMENT', rounding: 'PAISE_HALF_UP', prorate: false, balancing: false, character: 'LEAVE_ENCASHMENT', exemptUnder: 'NONE' });
    expect(out.character).toBe('LEAVE_ENCASHMENT');
  });

  it('validateComponentDef still refuses a character it does not know', () => {
    // The guard is the whole point: a character the law does not define must
    // never be accepted, however plausible it looks.
    expect(() => validateComponentDef({ code: 'X', name: 'X', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'NOT_A_CHARACTER', exemptUnder: 'NONE' })).toThrow(ValidationError);
  });

  it('validateSalaryVersionBody rejects missing monthly for FIXED', () => {
    expect(() => validateSalaryVersionBody({
      ctcPaise: '100',
      components: { components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }], monthly: {} },
      validFrom: '2026-01-01',
    })).toThrow(ValidationError);
  });

  it('validateSalaryVersionBody rejects non-integer monthly', () => {
    expect(() => validateSalaryVersionBody({
      ctcPaise: '100',
      components: { components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }], monthly: { BASIC: '1.5' } },
      validFrom: '2026-01-01',
    })).toThrow(ValidationError);
  });

  it('validateSalaryVersionBody accepts valid body', () => {
    const out = validateSalaryVersionBody({
      ctcPaise: '100',
      components: { components: [{ code: 'BASIC', name: 'Basic', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' }], monthly: { BASIC: '100' } },
      validFrom: '2026-01-01',
    });
    expect(out.validFrom).toBe('2026-01-01');
  });

  it('isStateCode validates two-letter', () => {
    expect(isStateCode('MH')).toBe(true);
    expect(isStateCode('M')).toBe(false);
    expect(isStateCode('mh')).toBe(false);
  });

  it('isShiftTime validates HH:MM', () => {
    expect(isShiftTime('09:30')).toBe(true);
    expect(isShiftTime('24:00')).toBe(false);
    expect(isShiftTime('9:30')).toBe(false);
  });
});