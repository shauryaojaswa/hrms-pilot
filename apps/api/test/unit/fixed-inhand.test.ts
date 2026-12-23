import { describe, expect, it } from 'vitest';
import type { ComponentDef } from '@hrms/payroll-engine';
import { checkFixedInhand } from '../../src/salary-imports/fixed-inhand.js';

const DEFS: ComponentDef[] = [
  { code: 'BASIC', name: 'Basic + DA', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'BASIC', exemptUnder: 'NONE' },
  { code: 'HRA', name: 'HRA', kind: 'EARNING', source: 'FIXED', rounding: 'PAISE_HALF_UP', prorate: true, balancing: false, character: 'HOUSE_ACCOMMODATION', exemptUnder: 'HRA' },
];

describe('checkFixedInhand', () => {
  it('computes full-payable-days net and compares without ever touching monthly amounts', () => {
    const monthly = Object.freeze({ BASIC: '1500000', HRA: '600000' });
    const first = checkFixedInhand({
      statedPaise: '0',
      monthly,
      components: DEFS,
      policy: {},
      statutory: { flags: { pf: true, esi: false, ptExempt: true }, gender: 'MALE', dateOfBirth: '1990-01-01', stateCode: 'MH' },
      validFrom: '2026-11-01',
    });
    expect(first.computedNetPaise).not.toBeNull();
    // Net at full days must be below gross (PF deducted) and above half gross.
    expect(BigInt(first.computedNetPaise!)).toBeLessThan(2100000n);
    expect(BigInt(first.computedNetPaise!)).toBeGreaterThan(1500000n);

    const exact = checkFixedInhand({
      statedPaise: first.computedNetPaise!,
      monthly,
      components: DEFS,
      policy: {},
      statutory: { flags: { pf: true, esi: false, ptExempt: true }, gender: 'MALE', dateOfBirth: '1990-01-01', stateCode: 'MH' },
      validFrom: '2026-11-01',
    });
    expect(exact.status).toBe('MATCH');
    expect(exact.differencePaise).toBe('0');

    const off = checkFixedInhand({
      statedPaise: (BigInt(first.computedNetPaise!) + 500000n).toString(),
      monthly,
      components: DEFS,
      policy: {},
      statutory: { flags: { pf: true, esi: false, ptExempt: true }, gender: 'MALE', dateOfBirth: '1990-01-01', stateCode: 'MH' },
      validFrom: '2026-11-01',
    });
    expect(off.status).toBe('DIFFERS');
    expect(off.differencePaise).toBe('500000');
    expect(Object.keys(monthly).sort()).toEqual(['BASIC', 'HRA']);
    expect(monthly).toEqual({ BASIC: '1500000', HRA: '600000' });
  });

  it('honours statutory flags (no PF flag means higher net) and never guesses on invalid input', () => {
    const args = {
      statedPaise: '1000000',
      monthly: { BASIC: '1500000' },
      components: [DEFS[0]!],
      policy: {},
      validFrom: '2026-11-01',
    };
    const pfOn = checkFixedInhand({ ...args, statutory: { flags: { pf: true }, gender: 'FEMALE', dateOfBirth: null, stateCode: 'MH' } });
    const pfOff = checkFixedInhand({ ...args, statutory: { flags: { pf: false }, gender: 'FEMALE', dateOfBirth: null, stateCode: 'MH' } });
    expect(pfOff.computedNetPaise).not.toBe(pfOn.computedNetPaise);
    expect(BigInt(pfOff.computedNetPaise!)).toBeGreaterThan(BigInt(pfOn.computedNetPaise!));

    const invalid = checkFixedInhand({ ...args, statedPaise: '-5', statutory: { flags: {}, gender: null, dateOfBirth: null, stateCode: null } });
    expect(invalid.status).toBe('UNVERIFIED');
    expect(invalid.computedNetPaise).toBeNull();
  });
});
