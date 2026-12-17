import { describe, expect, it } from 'vitest';
import { rupeesToPaise as R } from '@hrms/money';
import {
  VERIFIED_RULE_PACKS,
  computeLwf,
  computePt,
  resolveRulePack,
  type LwfPayload,
  type PtPayload,
} from '@hrms/payroll-engine';

// ───────────────────────── helpers ─────────────────────────

interface PtOpts {
  month?: number;
  date?: string;
  localBody?: string | null;
  gender?: 'MALE' | 'FEMALE' | 'OTHER';
  age?: number | null;
  exempt?: boolean;
}

function pt(state: string, gross: string, opts: PtOpts = {}) {
  const pack = resolveRulePack<PtPayload>(
    VERIFIED_RULE_PACKS,
    'PT',
    opts.date ?? '2026-11-15',
    state,
    opts.localBody ?? null,
  );
  return computePt({
    grossPaise: R(gross),
    statutoryWagesPaise: R(gross),
    exempt: opts.exempt ?? false,
    gender: opts.gender ?? 'MALE',
    ageYears: opts.age ?? 30,
    month: opts.month ?? 11,
    pack,
  });
}

interface LwfOpts {
  month?: number;
  date?: string;
  supervisory?: boolean;
  exempt?: boolean;
}

function lwf(state: string, gross: string, opts: LwfOpts = {}) {
  const pack = resolveRulePack<LwfPayload>(
    VERIFIED_RULE_PACKS,
    'LWF',
    opts.date ?? '2026-11-15',
    state,
  );
  return computeLwf({
    grossPaise: R(gross),
    exempt: opts.exempt ?? false,
    supervisory: opts.supervisory ?? false,
    month: opts.month ?? 11,
    pack,
  });
}

const amountOf = (lines: ReturnType<typeof lwf>, code: string) =>
  lines.find((l) => l.code === code)?.amountPaise ?? 0n;

// ───────────────────────── PT ─────────────────────────

describe('PT — state packs', () => {
  it('every encoded state resolves; unencoded states fail loudly', () => {
    const encoded = [
      'AP', 'AS', 'BR', 'CG', 'GJ', 'KA', 'KL', 'MP', 'MH', 'MZ', 'NL', 'OD', 'PB', 'TG', 'TR', 'WB',
      'AN', 'AR', 'CH', 'DH', 'DL', 'GA', 'HR', 'HP', 'JK', 'LA', 'LD', 'RJ', 'UT', 'UP',
    ];
    for (const state of encoded) {
      expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-11-15', state), state).not.toThrow();
    }
    expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-11-15', 'TN', 'GCC')).not.toThrow();

    // Deliberately unencoded — law not verified from a primary source.
    for (const state of ['JH', 'MN', 'ML', 'PY', 'SK']) {
      expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-11-15', state), state).toThrow();
    }
    // Tamil Nadu outside Greater Chennai sets its own slab.
    expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'PT', '2026-11-15', 'TN', 'MADURAI')).toThrow();
  });

  it('Andhra Pradesh and Telangana — monthly ₹0 / ₹150 / ₹200', () => {
    for (const state of ['AP', 'TG']) {
      expect(pt(state, '15000').amountPaise).toBe(0n);
      expect(pt(state, '15000.01').amountPaise).toBe(R('150'));
      expect(pt(state, '20000').amountPaise).toBe(R('150'));
      expect(pt(state, '20000.01').amountPaise).toBe(R('200'));
    }
  });

  it('Assam — 2025 table: ₹180 band and the ₹25,000 boundary in ₹208', () => {
    expect(pt('AS', '15000').amountPaise).toBe(0n);
    expect(pt('AS', '15000.01').amountPaise).toBe(R('180'));
    expect(pt('AS', '24999').amountPaise).toBe(R('180'));
    expect(pt('AS', '25000').amountPaise).toBe(R('208'));
    expect(pt('AS', '24999.99').amountPaise).toBe(R('180'));
  });

  it('Bihar — annual slabs charged only in September', () => {
    expect(pt('BR', '20000', { month: 9 }).amountPaise).toBe(0n); // ₹2.4L/yr
    expect(pt('BR', '30000', { month: 9 }).amountPaise).toBe(R('1000')); // ₹3.6L/yr
    expect(pt('BR', '50000', { month: 9 }).amountPaise).toBe(R('2000')); // ₹6L/yr
    expect(pt('BR', '90000', { month: 9 }).amountPaise).toBe(R('2500')); // ₹10.8L/yr
    expect(pt('BR', '50000', { month: 10 }).amountPaise).toBe(0n);
  });

  it('Chhattisgarh, Odisha, and never-levying states charge nothing', () => {
    expect(pt('CG', '100000').amountPaise).toBe(0n);
    expect(pt('OD', '100000').amountPaise).toBe(0n);
    expect(pt('HR', '200000').amountPaise).toBe(0n);
    expect(pt('DL', '200000').amountPaise).toBe(0n);
    expect(pt('UP', '200000').amountPaise).toBe(0n);
    expect(pt('JK', '200000').amountPaise).toBe(0n);
    // Odisha's repeal is effective 1 Apr 2026 — earlier periods have no pack.
    expect(() => pt('OD', '100000', { date: '2026-03-31' })).toThrow();
  });

  it('Gujarat — exactly ₹12,000 is nil', () => {
    expect(pt('GJ', '12000').amountPaise).toBe(0n);
    expect(pt('GJ', '12000.01').amountPaise).toBe(R('200'));
    expect(pt('GJ', '50000').amountPaise).toBe(R('200'));
  });

  it('Karnataka — ₹300 in February, ₹200 otherwise, 60+ exempt', () => {
    expect(pt('KA', '24999.99', { month: 2 }).amountPaise).toBe(0n);
    expect(pt('KA', '25000', { month: 1 }).amountPaise).toBe(R('200'));
    expect(pt('KA', '25000', { month: 2 }).amountPaise).toBe(R('300'));
    expect(pt('KA', '30000', { month: 2, age: 61 }).amountPaise).toBe(0n);
  });

  it('Kerala — half-yearly slabs collected in August and February', () => {
    expect(pt('KL', '1900', { month: 8 }).amountPaise).toBe(0n); // ₹11,400/half-year
    expect(pt('KL', '2000', { month: 8 }).amountPaise).toBe(R('320')); // ₹12,000
    expect(pt('KL', '5000', { month: 2 }).amountPaise).toBe(R('600')); // ₹30,000
    expect(pt('KL', '10000', { month: 8 }).amountPaise).toBe(R('750')); // ₹60,000
    expect(pt('KL', '25000', { month: 2 }).amountPaise).toBe(R('1250')); // ₹1,50,000
    expect(pt('KL', '25000', { month: 7 }).amountPaise).toBe(0n);
  });

  it('Madhya Pradesh — annual slabs deducted monthly, with the March true-up', () => {
    expect(pt('MP', '18000', { month: 4 }).amountPaise).toBe(0n); // ₹2.16L/yr
    expect(pt('MP', '20000', { month: 4 }).amountPaise).toBe(R('125'));
    expect(pt('MP', '20000', { month: 3 }).amountPaise).toBe(R('125'));
    expect(pt('MP', '30000', { month: 4 }).amountPaise).toBe(R('166')); // ₹3.6L/yr
    expect(pt('MP', '30000', { month: 3 }).amountPaise).toBe(R('174'));
    expect(pt('MP', '40000', { month: 4 }).amountPaise).toBe(R('208')); // ₹4.8L/yr
    expect(pt('MP', '40000', { month: 3 }).amountPaise).toBe(R('212'));
  });

  it('Maharashtra — women nil up to ₹25,000; February ₹300 only on the top slab', () => {
    expect(pt('MH', '25000', { gender: 'FEMALE' }).amountPaise).toBe(0n);
    expect(pt('MH', '25000.01', { gender: 'FEMALE', month: 2 }).amountPaise).toBe(R('300'));
    expect(pt('MH', '25000.01', { gender: 'FEMALE', month: 1 }).amountPaise).toBe(R('200'));
    expect(pt('MH', '7500').amountPaise).toBe(0n);
    expect(pt('MH', '7501', { month: 2 }).amountPaise).toBe(R('175'));
    expect(pt('MH', '10001', { month: 2 }).amountPaise).toBe(R('300'));
  });

  it('Mizoram — monthly gross-income slabs', () => {
    expect(pt('MZ', '5000').amountPaise).toBe(0n);
    expect(pt('MZ', '5000.01').amountPaise).toBe(R('75'));
    expect(pt('MZ', '20000').amountPaise).toBe(R('195'));
    expect(pt('MZ', '20000.01').amountPaise).toBe(R('208'));
  });

  it('Nagaland — boundary rupees fall in the higher band', () => {
    expect(pt('NL', '3999.99').amountPaise).toBe(0n);
    expect(pt('NL', '4000').amountPaise).toBe(R('35'));
    expect(pt('NL', '5000').amountPaise).toBe(R('75'));
    expect(pt('NL', '7000').amountPaise).toBe(R('110'));
    expect(pt('NL', '9000').amountPaise).toBe(R('180'));
    expect(pt('NL', '12000').amountPaise).toBe(R('208'));
  });

  it('Punjab — flat ₹200 per month', () => {
    expect(pt('PB', '8000').amountPaise).toBe(R('200'));
    expect(pt('PB', '100000').amountPaise).toBe(R('200'));
  });

  it('Tripura — ₹150 band and ₹208 above ₹15,000', () => {
    expect(pt('TR', '7500').amountPaise).toBe(0n);
    expect(pt('TR', '7501').amountPaise).toBe(R('150'));
    expect(pt('TR', '15000').amountPaise).toBe(R('150'));
    expect(pt('TR', '15000.01').amountPaise).toBe(R('208'));
  });

  it('West Bengal — old and new schedules switch on 1 Oct 2026', () => {
    expect(pt('WB', '45000', { date: '2026-09-15' }).amountPaise).toBe(R('200'));
    expect(pt('WB', '45000', { date: '2026-10-15' }).amountPaise).toBe(R('140'));
    expect(pt('WB', '60000', { date: '2026-10-15' }).amountPaise).toBe(R('170'));
    expect(pt('WB', '20000', { date: '2026-10-15' }).amountPaise).toBe(0n);
    expect(pt('WB', '20000.01', { date: '2026-10-15' }).amountPaise).toBe(R('100'));
    expect(pt('WB', '100000.01', { date: '2026-10-15' }).amountPaise).toBe(R('208'));
  });
});

// ───────────────────────── LWF ─────────────────────────

describe('LWF — state packs', () => {
  it('every encoded state resolves; Kerala (a) now encoded, Shops fund not modelled', () => {
    const encoded = [
      'AP', 'CH', 'CG', 'DL', 'GA', 'GJ', 'HR', 'KA', 'KL', 'MP', 'MH', 'OD', 'PB', 'TN', 'TG', 'WB',
      'AN', 'AR', 'AS', 'BR', 'DH', 'HP', 'JK', 'JH', 'LA', 'LD', 'MN', 'ML', 'MZ', 'NL', 'PY', 'RJ', 'SK', 'TR', 'UP', 'UT',
    ];
    for (const state of encoded) {
      expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'LWF', '2026-11-15', state), state).not.toThrow();
    }
    expect(() => resolveRulePack(VERIFIED_RULE_PACKS, 'LWF', '2026-11-15', 'KL')).not.toThrow();
  });

  it('Andhra Pradesh — ₹30 / ₹70 annually, from December wages', () => {
    const lines = lwf('AP', '30000', { month: 12 });
    expect(amountOf(lines, 'LWF_EMPLOYEE')).toBe(R('30'));
    expect(amountOf(lines, 'LWF_EMPLOYER')).toBe(R('70'));
    expect(lwf('AP', '30000', { month: 11 })).toEqual([]);
  });

  it('Chandigarh and Punjab — monthly ₹5 / ₹20', () => {
    for (const state of ['CH', 'PB']) {
      const lines = lwf(state, '20000', { month: 7 });
      expect(amountOf(lines, 'LWF_EMPLOYEE'), state).toBe(R('5'));
      expect(amountOf(lines, 'LWF_EMPLOYER'), state).toBe(R('20'));
    }
  });

  it('Chhattisgarh — ₹15 / ₹45 half-yearly with the ₹1,500 establishment floor in the pack', () => {
    const lines = lwf('CG', '20000', { month: 6 });
    expect(amountOf(lines, 'LWF_EMPLOYEE')).toBe(R('15'));
    expect(amountOf(lines, 'LWF_EMPLOYER')).toBe(R('45'));
    const pack = resolveRulePack<LwfPayload>(VERIFIED_RULE_PACKS, 'LWF', '2026-11-15', 'CG');
    expect(pack.payload.employerMinPerEstablishmentPaise).toBe(R('1500'));
  });

  it('Haryana — 0.2% capped at ₹35, employer twice the employee share', () => {
    const capped = lwf('HR', '20000', { month: 6 });
    expect(amountOf(capped, 'LWF_EMPLOYEE')).toBe(R('35'));
    expect(amountOf(capped, 'LWF_EMPLOYER')).toBe(R('70'));

    const small = lwf('HR', '10000', { month: 6 });
    expect(amountOf(small, 'LWF_EMPLOYEE')).toBe(R('20'));
    expect(amountOf(small, 'LWF_EMPLOYER')).toBe(R('40'));

    // ₹1,750 × 0.2% = ₹3.50 → nearest rupee HALF_UP = ₹4; employer ₹7.
    const rounded = lwf('HR', '1750', { month: 6 });
    expect(amountOf(rounded, 'LWF_EMPLOYEE')).toBe(R('4'));
    expect(amountOf(rounded, 'LWF_EMPLOYER')).toBe(R('7'));

    // 2025 pack has the ₹34 / ₹68 caps.
    const y2025 = lwf('HR', '20000', { month: 6, date: '2025-11-15' });
    expect(amountOf(y2025, 'LWF_EMPLOYEE')).toBe(R('34'));
    expect(amountOf(y2025, 'LWF_EMPLOYER')).toBe(R('68'));
  });

  it('Goa — ₹60 / ₹180 per half-year (the Act, not the Board web page)', () => {
    const lines = lwf('GA', '25000', { month: 6 });
    expect(amountOf(lines, 'LWF_EMPLOYEE')).toBe(R('60'));
    expect(amountOf(lines, 'LWF_EMPLOYER')).toBe(R('180'));
    expect(lwf('GA', '25000', { month: 3 })).toEqual([]);
  });

  it('Gujarat — ₹6 / ₹12 half-yearly; supervisors above ₹3,500 excluded', () => {
    const lines = lwf('GJ', '20000', { month: 12 });
    expect(amountOf(lines, 'LWF_EMPLOYEE')).toBe(R('6'));
    expect(amountOf(lines, 'LWF_EMPLOYER')).toBe(R('12'));
    expect(lwf('GJ', '20000', { month: 12, supervisory: true })).toEqual([]);
    expect(lwf('GJ', '3000', { month: 12, supervisory: true })).not.toEqual([]);
  });

  it('Madhya Pradesh — employer share raised to ₹50 with a ₹2,500 floor from 30 Jan 2026', () => {
    const now = lwf('MP', '20000', { month: 6, date: '2026-11-15' });
    expect(amountOf(now, 'LWF_EMPLOYEE')).toBe(R('10'));
    expect(amountOf(now, 'LWF_EMPLOYER')).toBe(R('50'));
    const packNow = resolveRulePack<LwfPayload>(VERIFIED_RULE_PACKS, 'LWF', '2026-11-15', 'MP');
    expect(packNow.payload.employerMinPerEstablishmentPaise).toBe(R('2500'));

    const before = lwf('MP', '20000', { month: 6, date: '2026-01-15' });
    expect(amountOf(before, 'LWF_EMPLOYER')).toBe(R('30'));
    const packBefore = resolveRulePack<LwfPayload>(VERIFIED_RULE_PACKS, 'LWF', '2026-01-15', 'MP');
    expect(packBefore.payload.employerMinPerEstablishmentPaise).toBe(R('1500'));
  });

  it('Tamil Nadu — deducted only from December wages; supervisor threshold ₹15,000', () => {
    const dec = lwf('TN', '20000', { month: 12 });
    expect(amountOf(dec, 'LWF_EMPLOYEE')).toBe(R('20'));
    expect(amountOf(dec, 'LWF_EMPLOYER')).toBe(R('40'));
    expect(lwf('TN', '20000', { month: 1 })).toEqual([]);
    expect(lwf('TN', '20000', { month: 12, supervisory: true })).toEqual([]);
    expect(lwf('TN', '10000', { month: 12, supervisory: true })).not.toEqual([]);
  });

  it('West Bengal — employer share ₹30 from 1 Jan 2024 (₹15 before)', () => {
    const old = lwf('WB', '20000', { month: 12, date: '2023-12-15' });
    expect(amountOf(old, 'LWF_EMPLOYEE')).toBe(R('3'));
    expect(amountOf(old, 'LWF_EMPLOYER')).toBe(R('15'));
    const now = lwf('WB', '20000', { month: 6, date: '2024-06-15' });
    expect(amountOf(now, 'LWF_EMPLOYEE')).toBe(R('3'));
    expect(amountOf(now, 'LWF_EMPLOYER')).toBe(R('30'));
  });

  it('Odisha — ₹20 / ₹40 annual, deducted in December', () => {
    const lines = lwf('OD', '20000', { month: 12 });
    expect(amountOf(lines, 'LWF_EMPLOYEE')).toBe(R('20'));
    expect(amountOf(lines, 'LWF_EMPLOYER')).toBe(R('40'));
    expect(lwf('OD', '20000', { month: 7 })).toEqual([]);
  });

  it('states with no LWF fund produce no lines in any month', () => {
    for (const state of ['UP', 'UT', 'RJ', 'BR', 'AS', 'HP']) {
      for (const month of [6, 12]) {
        expect(lwf(state, '25000', { month }), `${state} ${month}`).toEqual([]);
      }
    }
  });

  it('Kerala — ₹45 / ₹45 per half-year, charged in June and December only', () => {
    const jun = lwf('KL', '20000', { month: 6 });
    expect(amountOf(jun, 'LWF_EMPLOYEE')).toBe(R('45'));
    expect(amountOf(jun, 'LWF_EMPLOYER')).toBe(R('45'));

    const dec = lwf('KL', '20000', { month: 12 });
    expect(amountOf(dec, 'LWF_EMPLOYEE')).toBe(R('45'));
    expect(amountOf(dec, 'LWF_EMPLOYER')).toBe(R('45'));

    expect(lwf('KL', '20000', { month: 3 })).toEqual([]);
    expect(lwf('KL', '20000', { month: 7 })).toEqual([]);

    const pack = resolveRulePack<LwfPayload>(VERIFIED_RULE_PACKS, 'LWF', '2026-11-15', 'KL');
    expect(pack.payload.employeePaise).toBe(R('45'));
    expect(pack.payload.employerPaise).toBe(R('45'));
    expect(pack.payload.frequency).toBe('HALF_YEARLY');
    expect(pack.payload.chargeMonths).toEqual([6, 12]);
  });
});
