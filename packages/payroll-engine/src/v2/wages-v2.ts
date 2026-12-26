/**
 * Clean-room s.2(y) / s.2(88) wage base & second-proviso payment wages — exact integer paise.
 *
 * Fixes verified against CoW s.2(y) Gazette verbatim:
 *  1. paymentWagesPaise double-count fixed: hrlance computed `statutoryWages + secondProvisoItems`,
 *     re-adding (d),(f),(g),(h) amounts that already entered 50% add-back. Exact second-proviso formula:
 *     move S = sum(d,f,g,h) from exclusions into core (`core' = core + S`, `excluded' = excluded − S`),
 *     then apply the same 50% proviso on `excluded'` against the invariant denominator.
 *     Identities guaranteed for all non-negative inputs:
 *       - paymentWages >= core + S (all (d),(f),(g),(h) included)
 *       - paymentWages >= statutoryWages (moving exclusions into core never lowers wages)
 *       - denominator unchanged
 *  2. `denominatorIncludesDenominatorOnly` explicit pack boolean (SME sign-off required to flip pack default).
 *  3. `hraSalaryPaise` (Rule 279(2)(b) / s.19(2)(b) style salary = basic + DA if provided under terms,
 *     EXCLUDING retaining allowance & all other allowances) separated from statutory `basicDaStatutoryPaise`.
 */
import { roundHalfUpDiv } from './rational.js';

export type WageClassV2 = 'CORE' | 'EXCLUDED' | 'DENOMINATOR_ONLY' | 'OUTSIDE';

export interface WageItemV2 {
  code: string;
  character: string;
  amountPaise: bigint;
  isDaProvidedUnderTerms?: boolean;
}

export interface WagePackV2 {
  wageFloorRatioPpm: bigint;
  addBackEnabled: boolean;
  denominatorIncludesDenominatorOnly: boolean;
  classes: Readonly<Record<string, WageClassV2>>;
  secondProvisoCharacters: readonly string[]; // CoW s.2(y) clauses (d),(f),(g),(h): CONVEYANCE, HRA, AWARD_SETTLEMENT, OVERTIME
}

export interface WageComputationV2 {
  corePaise: bigint;
  excludedPoolPaise: bigint;
  denominatorOnlyPaise: bigint;
  outsidePaise: bigint;
  denominatorPaise: bigint;
  limitPaise: bigint;
  addBackPaise: bigint;
  statutoryWagesPaise: bigint;
  paymentWagesPaise: bigint;
  hraSalaryPaise: bigint;
  basicDaStatutoryPaise: bigint;
  traceInputs: Record<string, string>;
}

export function computeWagesV2(items: readonly WageItemV2[], pack: WagePackV2): WageComputationV2 {
  let core = 0n, excluded = 0n, denomOnly = 0n, outside = 0n;
  let secondProviso = 0n, hraSalary = 0n, basicDaStatutory = 0n;
  const spSet = new Set(pack.secondProvisoCharacters);

  for (const item of items) {
    if (item.amountPaise < 0n) throw new Error(`Negative wage item ${item.code}`);
    const cls = pack.classes[item.character] ?? 'CORE'; // unknown character defaults to CORE (wages by legal default)
    if (cls === 'CORE') core += item.amountPaise;
    else if (cls === 'EXCLUDED') excluded += item.amountPaise;
    else if (cls === 'DENOMINATOR_ONLY') denomOnly += item.amountPaise;
    else outside += item.amountPaise;

    if (spSet.has(item.character)) {
      if (cls !== 'EXCLUDED') throw new Error(`Second-proviso character ${item.character} must have WageClass EXCLUDED in pack`);
      secondProviso += item.amountPaise;
    }
    if (item.character === 'BASIC') {
      hraSalary += item.amountPaise;
      basicDaStatutory += item.amountPaise;
    } else if (item.character === 'RETAINING_ALLOWANCE') {
      basicDaStatutory += item.amountPaise;
    } else if (item.character === 'DEARNESS_ALLOWANCE') {
      basicDaStatutory += item.amountPaise;
      if (item.isDaProvidedUnderTerms !== false) hraSalary += item.amountPaise;
    }
  }

  const denominator = core + excluded + (pack.denominatorIncludesDenominatorOnly ? denomOnly : 0n);
  const limit = roundHalfUpDiv(denominator * pack.wageFloorRatioPpm, 1_000_000n);
  const addBack = pack.addBackEnabled && excluded > limit ? excluded - limit : 0n;
  const statutoryWages = core + addBack;

  const excludedPrime = excluded - secondProviso;
  const corePrime = core + secondProviso;
  const addBackPrime = pack.addBackEnabled && excludedPrime > limit ? excludedPrime - limit : 0n;
  const paymentWages = corePrime + addBackPrime;

  return {
    corePaise: core,
    excludedPoolPaise: excluded,
    denominatorOnlyPaise: denomOnly,
    outsidePaise: outside,
    denominatorPaise: denominator,
    limitPaise: limit,
    addBackPaise: addBack,
    statutoryWagesPaise: statutoryWages,
    paymentWagesPaise: paymentWages,
    hraSalaryPaise: hraSalary,
    basicDaStatutoryPaise: basicDaStatutory,
    traceInputs: {
      corePaise: core.toString(),
      excludedPoolPaise: excluded.toString(),
      denominatorOnlyPaise: denomOnly.toString(),
      outsidePaise: outside.toString(),
      denominatorPaise: denominator.toString(),
      limitPaise: limit.toString(),
      addBackPaise: addBack.toString(),
      statutoryWagesPaise: statutoryWages.toString(),
      paymentWagesPaise: paymentWages.toString(),
      hraSalaryPaise: hraSalary.toString(),
      basicDaStatutoryPaise: basicDaStatutory.toString(),
    },
  };
}
