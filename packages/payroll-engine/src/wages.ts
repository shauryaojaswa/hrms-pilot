/**
 * The wage base — the single most mis-implemented part of Indian payroll.
 *
 * Code on Wages s.2(y) / Code on Social Security s.2(88):
 *   wages = all remuneration, INCLUDING basic + DA + retaining allowance,
 *   but EXCLUDING the enumerated items (a)–(k).
 *   Proviso: if the excluded items in clauses (a)–(i) exceed 50% of ALL
 *   remuneration, the excess is DEEMED to be remuneration and added to wages.
 *
 * Two things implementers routinely get wrong:
 *   1. It is NOT "basic must be 50% of CTC". It is an add-back on the
 *      EXCLUDED pool. A structure with 30% basic whose excluded allowances
 *      stay under 50% of remuneration triggers nothing.
 *   2. The test pool is clauses (a)–(i) only. Gratuity (j) and retrenchment
 *      compensation (k) are NOT in the pool, but ARE in the denominator —
 *      they enlarge the permitted allowance without ever being added back.
 *
 * MoLE's own worked example: total remuneration 76,000; basic+DA 20,000;
 * allowances (a)–(i) 40,000; gratuity+retrenchment 16,000.
 *   denominator 76,000 → limit 38,000 → pool 40,000 → add-back 2,000
 *   → wages 22,000.
 */
import { RoundingMode, fromDecimal, paise, toDecimal, type Paise } from '@hrms/money';
import type { RulePack, WagesPayload } from './rulepacks.js';
import type { TraceNode, WageCharacter, WageClass } from './types.js';

const ZERO = paise(0);

export interface WageItem {
  code: string;
  character: WageCharacter;
  amountPaise: Paise;
}

export interface WageComputation {
  /** Always wages (basic, DA, retaining, and anything not enumerated). */
  corePaise: Paise;
  /** Excluded items in clauses (a)–(i) — the 50% test pool. */
  excludedPoolPaise: Paise;
  /** Gratuity / retrenchment — denominator-only class (clauses (j),(k)). */
  denominatorOnlyPaise: Paise;
  /** Not wages at all (incentives, ESOP, variable pay, reimbursements). */
  outsidePaise: Paise;
  denominatorPaise: Paise;
  limitPaise: Paise;
  addBackPaise: Paise;
  /** core + add-back — the base for PF, ESI, bonus and gratuity. */
  statutoryWagesPaise: Paise;
  /**
   * Wages for the equal-pay and payment-of-wages limbs (second proviso to
   * s.2(y)): conveyance, HRA, award/settlement and overtime ARE included.
   * Computed by moving those items out of the exclusion pool into core and
   * re-applying the 50% proviso on the remaining pool — never by adding them
   * a second time to `statutoryWagesPaise` (F-40).
   */
  paymentWagesPaise: Paise;
  /** Basic + DA + retaining — the statutory "basic wages" view. */
  basicDaPaise: Paise;
  /**
   * Basic + DA only (retaining allowance excluded) — the salary base for the
   * HRA exemption (Rule 279) and the employer-NPS percentage cap (s.124).
   */
  hraSalaryPaise: Paise;
  trace: TraceNode;
}

export function classOfCharacter(pack: RulePack<WagesPayload>, character: WageCharacter): WageClass {
  // Default is CORE: the legal default is that remuneration IS wages unless it
  // is an enumerated exclusion. Unknown characters must not silently escape.
  return pack.payload.classes[character] ?? 'CORE';
}

export function computeStatutoryWages(
  items: readonly WageItem[],
  pack: RulePack<WagesPayload>,
): WageComputation {
  const { payload } = pack;
  const basicDaCharacters = new Set<WageCharacter>(payload.basicDaCharacters);

  let core = ZERO;
  let excluded = ZERO;
  let denominatorOnly = ZERO;
  let outside = ZERO;
  let basicDa = ZERO;
  let hraSalary = ZERO;
  let secondProvisoExcluded = ZERO;
  let secondProvisoOther = ZERO;
  const unknownCharacters: string[] = [];
  const SECOND_PROVISO: WageCharacter[] = ['CONVEYANCE', 'HRA', 'AWARD_SETTLEMENT', 'OVERTIME'];

  for (const item of items) {
    if (!(item.character in payload.classes)) unknownCharacters.push(item.character);
    const cls = classOfCharacter(pack, item.character);
    switch (cls) {
      case 'CORE':
        core = (core + item.amountPaise) as Paise;
        break;
      case 'EXCLUDED':
        excluded = (excluded + item.amountPaise) as Paise;
        break;
      case 'DENOMINATOR_ONLY':
        denominatorOnly = (denominatorOnly + item.amountPaise) as Paise;
        break;
      case 'OUTSIDE':
        outside = (outside + item.amountPaise) as Paise;
        break;
    }
    if (basicDaCharacters.has(item.character)) basicDa = (basicDa + item.amountPaise) as Paise;
    if (basicDaCharacters.has(item.character) && item.character !== 'RETAINING_ALLOWANCE') {
      hraSalary = (hraSalary + item.amountPaise) as Paise;
    }
    if (SECOND_PROVISO.includes(item.character)) {
      if (cls === 'EXCLUDED') {
        secondProvisoExcluded = (secondProvisoExcluded + item.amountPaise) as Paise;
      } else if (cls !== 'CORE') {
        // Already in core when class CORE; otherwise move it into payment core.
        secondProvisoOther = (secondProvisoOther + item.amountPaise) as Paise;
      }
    }
  }

  const denominator = (
    core + excluded + (payload.denominatorIncludesDenominatorOnly ? denominatorOnly : ZERO)
  ) as Paise;
  const limit = fromDecimal(toDecimal(denominator).mul(payload.wageFloorRatio), RoundingMode.HALF_UP);
  const addBack =
    payload.addBackEnabled && excluded > limit ? ((excluded - limit) as Paise) : ZERO;
  const statutoryWages = (core + addBack) as Paise;

  // Second proviso to s.2(y): clauses (d),(f),(g),(h) (conveyance, HRA,
  // award/settlement, overtime) are included in "payment wages". Move them
  // out of the exclusion pool into core, then re-apply the 50% proviso on
  // the remaining pool against the unchanged denominator. Adding them on top
  // of statutoryWages double-counted every rupee that already entered through
  // the add-back (F-40).
  const excludedPrime = (excluded - secondProvisoExcluded) as Paise;
  const corePrime = (core + secondProvisoExcluded + secondProvisoOther) as Paise;
  const addBackPrime =
    payload.addBackEnabled && excludedPrime > limit ? ((excludedPrime - limit) as Paise) : ZERO;
  const paymentWages = (corePrime + addBackPrime) as Paise;

  return {
    corePaise: core,
    excludedPoolPaise: excluded,
    denominatorOnlyPaise: denominatorOnly,
    outsidePaise: outside,
    denominatorPaise: denominator,
    limitPaise: limit,
    addBackPaise: addBack,
    statutoryWagesPaise: statutoryWages,
    paymentWagesPaise: paymentWages,
    basicDaPaise: basicDa,
    hraSalaryPaise: hraSalary,
    trace: {
      rule: 'WAGES.s2y',
      rulePack: { code: pack.code, version: pack.version },
      formula:
        'wages = core + max(0, excludedPool − ratio × denominator); payment = core + secondProviso + max(0, (excludedPool − secondProviso) − ratio × denominator)',
      inputs: {
        corePaise: core.toString(),
        excludedPoolPaise: excluded.toString(),
        denominatorOnlyPaise: denominatorOnly.toString(),
        outsidePaise: outside.toString(),
        denominatorPaise: denominator.toString(),
        limitPaise: limit.toString(),
        addBackPaise: addBack.toString(),
        statutoryWagesPaise: statutoryWages.toString(),
        paymentWagesPaise: paymentWages.toString(),
        secondProvisoExcludedPaise: secondProvisoExcluded.toString(),
        hraSalaryPaise: hraSalary.toString(),
      },
      notes: [
        ...(!payload.addBackEnabled
          ? ['Add-back disabled for this period (pre-Code wage definition).']
          : addBack > ZERO
            ? ['Excluded allowances exceed 50% of remuneration — the excess is added back to wages.']
            : ['Excluded allowances are within 50% of remuneration — no add-back.']),
        ...(unknownCharacters.length > 0
          ? [`Unmapped wage character(s) treated as wages: ${unknownCharacters.join(', ')}`]
          : []),
      ],
    },
  };
}
