/**
 * The component catalogue's pure rules - no Postgres, no HTTP.
 *
 * What is pinned here is what the save path refuses:
 *   - a body the engine cannot read (character, rounding, missing formula);
 *   - a formula that closes a cycle (A -> B -> A, and A -> A);
 *   - a formula that names a code the catalogue does not have;
 *   - a rename through PATCH (a version is a new row of the same code).
 */
import { describe, expect, it } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import type { ComponentDef } from '@hrms/payroll-engine';
import { ValidationError } from '../../src/common/validation.js';
import {
  assertValidComponentDag,
  validateSalaryComponentInput,
  type SalaryComponentInput,
} from '../../src/salary-components/salary-components.validation.js';

const BASIC: SalaryComponentInput = {
  code: 'BASIC',
  label: 'Basic + DA',
  kind: 'EARNING',
  source: 'FIXED',
  formula: null,
  rounding: 'PAISE_HALF_UP',
  prorate: true,
  balancing: false,
  character: 'BASIC',
  exemptUnder: 'NONE',
  exportColumn: null,
  sortOrder: 10,
};

function def(code: string, formula?: string): ComponentDef {
  return {
    code,
    name: code,
    kind: 'EARNING',
    source: formula === undefined ? 'FIXED' : 'FORMULA',
    ...(formula === undefined ? {} : { formula }),
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'BASIC',
    exemptUnder: 'NONE',
  };
}

describe('validateSalaryComponentInput', () => {
  it('accepts a fixed earning and normalises the code and label', () => {
    const out = validateSalaryComponentInput({
      code: ' basic ',
      label: ' Basic + DA ',
      kind: 'earning',
      source: 'fixed',
      rounding: 'PAISE_HALF_UP',
      character: 'BASIC',
    });
    expect(out.code).toBe('BASIC');
    expect(out.label).toBe('Basic + DA');
    expect(out.kind).toBe('EARNING');
    expect(out.source).toBe('FIXED');
    expect(out.formula).toBeNull();
    // The defaults of a component nobody configured further.
    expect(out.prorate).toBe(true);
    expect(out.balancing).toBe(false);
    expect(out.exemptUnder).toBe('NONE');
    expect(out.sortOrder).toBe(0);
  });

  it('accepts a formula component that references a real code', () => {
    const out = validateSalaryComponentInput({
      ...BASIC,
      code: 'HRA',
      source: 'FORMULA',
      formula: ' round(BASIC * 0.4) ',
    });
    expect(out.formula).toBe('round(BASIC * 0.4)');
  });

  it('refuses a formula component without a formula', () => {
    expect(() =>
      validateSalaryComponentInput({ ...BASIC, source: 'FORMULA', formula: null }),
    ).toThrow(ValidationError);
  });

  it('refuses a character the payroll engine does not know', () => {
    expect(() =>
      validateSalaryComponentInput({ ...BASIC, character: 'NOT_A_CHARACTER' }),
    ).toThrow(ValidationError);
  });

  it('refuses a rounding the payroll engine does not know', () => {
    expect(() => validateSalaryComponentInput({ ...BASIC, rounding: 'NOPE' })).toThrow(
      ValidationError,
    );
  });

  it('refuses an export column longer than 80 characters', () => {
    expect(() => validateSalaryComponentInput({ ...BASIC, exportColumn: 'X'.repeat(81) })).toThrow(
      /exportColumn/,
    );
  });

  it('refuses a code change on PATCH, and keeps the code on a same-code PATCH', () => {
    expect(() =>
      validateSalaryComponentInput(
        { code: 'HRA' },
        { partial: true, currentCode: 'BASIC', current: BASIC },
      ),
    ).toThrow(/code cannot be changed/);

    const renamed = validateSalaryComponentInput(
      { code: 'basic', label: 'Basic (renamed)' },
      { partial: true, currentCode: 'BASIC', current: BASIC },
    );
    expect(renamed.code).toBe('BASIC');
    expect(renamed.label).toBe('Basic (renamed)');
    // Everything not in the body is the current version's value.
    expect(renamed.character).toBe('BASIC');
    expect(renamed.sortOrder).toBe(10);
  });

  it('refuses a PATCH code when nothing says what the current code is', () => {
    expect(() => validateSalaryComponentInput({ code: 'HRA' }, { partial: true })).toThrow(
      /code cannot be changed/,
    );
  });
});

describe('assertValidComponentDag', () => {
  it('accepts a formula that references an existing component', () => {
    expect(() => assertValidComponentDag([def('BASIC')], def('HRA', 'round(BASIC * 0.4)'))).not.toThrow();
  });

  it('refuses a two-component cycle, naming the cycle', () => {
    expect(() => assertValidComponentDag([def('A', 'B')], def('B', 'A'))).toThrow(
      BadRequestException,
    );
    try {
      assertValidComponentDag([def('A', 'B')], def('B', 'A'));
      expect.unreachable('the cycle should have been refused');
    } catch (error) {
      const message = (error as Error).message;
      expect(message).toMatch(/Circular/);
      expect(message).toMatch(/A/);
      expect(message).toMatch(/B/);
    }
  });

  it('refuses a component that references itself', () => {
    expect(() => assertValidComponentDag([], def('A', 'A'))).toThrow(BadRequestException);
    expect(() => assertValidComponentDag([], def('A', 'A'))).toThrow(/Circular/);
  });

  it('refuses a formula that references an unknown code', () => {
    expect(() => assertValidComponentDag([def('BASIC')], def('HRA', 'BASIC + NOPE'))).toThrow(
      BadRequestException,
    );
    expect(() => assertValidComponentDag([def('BASIC')], def('HRA', 'BASIC + NOPE'))).toThrow(
      /unknown identifier/,
    );
  });

  it('replaces the candidate code instead of duplicating it', () => {
    // The old A is FORMULA on B; the candidate A is FIXED. If both were kept,
    // the duplicate code would be refused - so a pass proves the replacement.
    expect(() => assertValidComponentDag([def('A', 'B'), def('B')], def('A'))).not.toThrow();
  });
});
