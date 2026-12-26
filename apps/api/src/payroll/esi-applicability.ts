/**
 * THE FIXED ESI APPLICABILITY BASIS OF A SALARY VERSION (O9).
 *
 * The owner's rule is `Basic+DA + Other > ₹21,000 -> nil`, decided from the
 * salary version rather than from a hand-kept flag. The limit is LAW DATA:
 * it is read from the ESI rule pack's `wageLimitPaise`, never hard-coded, and
 * the comparison follows the engine exactly - `computeEsi` warns only when
 * wages are STRICTLY greater than the limit, so an employee AT the limit is
 * covered.
 *
 * The basis is computed at FULL payable days (a synthetic 30-day month with no
 * LOP), because a salary version carries MONTHLY amounts: applicability is a
 * property of the month's wage, not of the days the employee happened to work
 * in one period.
 *
 * Which amounts form the basis:
 *   1. `policy.esiApplicabilityComponents`, when configured;
 *   2. else `policy.esiWageComponents`, when configured;
 *   3. else the engine's statutory wage base (s.2(88)) of the structure.
 *
 * The synthetic run uses a neutral state (KA has both a PT and an LWF pack) and
 * forces a 30-day divisor, so the proration factor is exactly 1 and the result
 * is the full-month amount whatever the tenant's own divisor or LOP model is.
 */
import {
  computeEmployeePayroll,
  resolveRulePack,
  type ComponentDef,
  type EmployeeSnapshot,
  type EsiPayload,
  type PayrollPolicy,
  type RulePack,
} from '@hrms/payroll-engine';
import { paise, type Paise } from '@hrms/money';

/** A month with 30 days: payable days = calendar days, factor = 1. */
const SYNTHETIC_PERIOD = {
  periodStart: '2026-11-01',
  periodEnd: '2026-11-30',
  financialYear: '2026-27',
};
/** A state with both a PT and an LWF pack, so the basis run never refuses. */
const SYNTHETIC_STATE = 'KA';

/** House defaults for the fields compute() requires; the company policy wins. */
const HOUSE_DEFAULTS: PayrollPolicy = {
  lopModel: 'FIXED_DIVISOR',
  lopDivisor: 30,
  otDivisorDays: 26,
  otHoursPerDay: 8,
  otMultiplier: '2',
  wageFloorEnabled: true,
  gratuityProvisionRate: '0.0481',
  bonusProvisionRate: '0.0833',
  minimumNetPaise: null,
};

export interface EsiApplicabilityInput {
  /** Monthly amounts of the salary version: component code -> integer paise. */
  monthly: Record<string, string | bigint>;
  components: ComponentDef[];
  /** The company policy (a partial is fine: house defaults fill the rest). */
  policy: Partial<PayrollPolicy>;
  packs: readonly RulePack[];
  /** The date whose ESI pack decides the wage limit (the version's validFrom). */
  asOf: string;
  /** Person with disability: the pack's ₹25,000 disability limit applies (S.O. 6339(E)). */
  disabled?: boolean;
}

export interface EsiApplicabilityDecision {
  applicable: boolean;
  basisPaise: string;
  limitPaise: string;
  basisCodes: string[];
  basisMode: 'COMPONENTS' | 'STATUTORY_WAGES';
}

/** The configured applicability component codes, or null for the statutory base. */
export function esiApplicabilityCodes(policy: Partial<PayrollPolicy>): string[] | null {
  for (const list of [policy.esiApplicabilityComponents, policy.esiWageComponents]) {
    if (!Array.isArray(list)) continue;
    const codes = [...new Set(list.filter((code) => typeof code === 'string' && code.length > 0))];
    if (codes.length > 0) return codes;
  }
  return null;
}

/**
 * The ESI wage limit of the pack in force on `asOf`.
 *
 * For a date before the first ESI pack (a historical salary version), the
 * earliest published pack's limit is used: there is no earlier law data to
 * read, and refusing to create a salary version over it would be worse than
 * applying the only limit the product knows.
 */
function esiWageLimitPaise(packs: readonly RulePack[], asOf: string, disabled = false): bigint {
  const pick = (p: EsiPayload): bigint => (disabled ? p.disabilityWageLimitPaise : p.wageLimitPaise);
  try {
    return pick(resolveRulePack<EsiPayload>(packs, 'ESI', asOf).payload);
  } catch {
    const earliest = packs
      .filter((pack) => pack.code === 'ESI')
      .sort((a, b) => a.effectiveFrom.localeCompare(b.effectiveFrom))[0];
    if (!earliest) throw new Error('no ESI rule-pack is published: the applicability limit is unknown');
    return pick(earliest.payload as EsiPayload);
  }
}

export function esiApplicabilityForMonthly(input: EsiApplicabilityInput): EsiApplicabilityDecision {
  const configured = esiApplicabilityCodes(input.policy);

  const monthly: Record<string, Paise> = {};
  for (const [code, amount] of Object.entries(input.monthly ?? {})) {
    monthly[code] = typeof amount === 'bigint' ? (amount as Paise) : paise(String(amount));
  }

  const snapshot: EmployeeSnapshot = {
    employeeId: 'esi-applicability',
    employeeCode: 'ESI-APPLICABILITY',
    joinDate: '2000-01-01',
    exitDate: null,
    state: SYNTHETIC_STATE,
    localBody: null,
    structure: { code: 'ESI_APPLICABILITY', name: 'ESI applicability basis', components: input.components },
    monthly,
    attendance: {
      presentDays: 30,
      halfDays: 0,
      absentDays: 0,
      lopLeaveDays: 0,
      paidLeaveDays: 0,
      weeklyOffDays: 0,
      holidayDays: 0,
      onDutyDays: 0,
      otMinutes: 0,
    },
    days: null,
    oneTime: [],
    loans: [],
    pf: { applicable: false, wageBasis: 'CEILING', epsEligible: false, vpfRate: null },
    esi: { applicable: false },
    pt: { exempt: true, gender: 'MALE', ageYears: 30 },
    lwf: { exempt: true, supervisory: false },
    gratuity: { eligible: false, yearsOfService: '0' },
    bonus: { daysWorkedInYear: null },
    tds: null,
  };

  const result = computeEmployeePayroll({
    snapshot,
    period: SYNTHETIC_PERIOD,
    policy: {
      // House defaults for anything the company policy does not set, so a
      // partial policy read from tenant_settings is enough.
      ...HOUSE_DEFAULTS,
      ...input.policy,
      // A full month: factor exactly 1 whatever the company's own divisor or
      // LOP model is. The gross-up option has no incentive entry to act on.
      lopModel: 'FIXED_DIVISOR',
      lopDivisor: 30,
      periodCredit: false,
      incentiveGrossUpRate: undefined,
      incentiveGrossUpCodes: undefined,
    },
    rulePacks: input.packs,
  });

  const limitPaise = esiWageLimitPaise(input.packs, input.asOf, input.disabled === true);

  let basisPaise: Paise;
  if (configured !== null) {
    const set = new Set(configured);
    basisPaise = result.lines
      .filter((line) => line.kind === 'EARNING' && set.has(line.code))
      .reduce((total, line) => (total + line.amountPaise) as Paise, paise(0));
  } else {
    basisPaise = result.statutoryWagesPaise;
  }

  return {
    // computeEsi tests `wages > limit` for the crossing, so AT the limit the
    // employee is still covered.
    applicable: basisPaise <= limitPaise,
    basisPaise: basisPaise.toString(),
    limitPaise: limitPaise.toString(),
    basisCodes: configured ?? [],
    basisMode: configured !== null ? 'COMPONENTS' : 'STATUTORY_WAGES',
  };
}

/**
 * Contribution-period key for S.O. 2351(E): Apr–Sep ('YYYY-04') or Oct–Mar ('YYYY-10').
 */
export function esiContributionPeriodKey(asOfIso: string): string {
  const y = Number(asOfIso.slice(0, 4));
  const m = Number(asOfIso.slice(5, 7));
  if (m >= 4 && m <= 9) return String(y) + '-04';
  if (m >= 10) return String(y) + '-10';
  return String(y - 1) + '-10';
}

/**
 * S.O. 2351(E) (Gazette 8 May 2026) first proviso to CoSS s.2(26):
 * an employee whose wages exceed the ceiling AFTER the beginning of a
 * contribution period continues to be covered for the remainder of that
 * contribution period (F-14). Caller supplies whether the employee was already
 * covered (and employed) at the start of this contribution period — so
 * `statutory_flags` gains NO extra keys.
 */
export function applyEsiContinuation(
  existingFlags: Record<string, unknown>,
  applicableNow: boolean,
  opts: { apprentice?: boolean; coveredAtPeriodStart?: boolean } = {},
): { flags: Record<string, unknown>; applicable: boolean; continued: boolean } {
  if (opts.apprentice === true) {
    return { flags: existingFlags.esi === false ? existingFlags : { ...existingFlags, esi: false }, applicable: false, continued: false };
  }
  if (!applicableNow && existingFlags.esi === true && opts.coveredAtPeriodStart === true) {
    return { flags: existingFlags, applicable: true, continued: true };
  }
  if (existingFlags.esi === applicableNow) {
    return { flags: existingFlags, applicable: applicableNow, continued: false };
  }
  return { flags: { ...existingFlags, esi: applicableNow }, applicable: applicableNow, continued: false };
}
