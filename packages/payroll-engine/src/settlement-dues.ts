/**
 * Full-and-final terminal dues — computed ONCE per employee, before TDS, so the
 * taxable portion of gratuity, leave encashment and notice pay is included in
 * the month's salary TDS withholding (F-12 / F-39). Lines are then appended in
 * the settlement section from this single computed result (never recomputed
 * differently later).
 *
 * Non-cash distinction does not apply here: gratuity/leave/notice ARE cash
 * EARNING lines (paid to the employee). For TDS they are one-time amounts of
 * this final period — passed to TDS as non-recurring so they are NOT multiplied
 * over the remaining months of the year.
 */
import { RoundingMode, fromDecimal, paise, rupeesToPaise, toDecimal, type Paise } from '@hrms/money';
import { addMonthsClampedIso, toDayNum } from './v2/civil.js';
import {
  computeGratuityEntitlementV2,
  computeGratuityTaxDeductionSl5Paise,
  computeGratuityTaxDeductionSl6Paise,
  computeLeaveEncashmentTaxDeductionSl14Paise,
  computeSalaryForS19_2bPaise,
} from './v2/retirement.js';
import { computeStatutoryWages, type WageItem } from './wages.js';
import type { RulePack, GratuityPayload, WagesPayload } from './rulepacks.js';
import type { PayrollException, PayrollLine, PayrollPolicy, EmployeeSnapshot } from './types.js';

const ZERO = paise(0);

function completedCalendarYears(joinDate: string, exitInclusive: string): number {
  const endEx = toDayNum(exitInclusive) + 1;
  let years = 0;
  while (years < 200 && toDayNum(addMonthsClampedIso(joinDate, (years + 1) * 12)) <= endEx) {
    years += 1;
  }
  return years;
}

export interface SettlementDuesResult {
  lines: PayrollLine[];
  exceptions: PayrollException[];
  /** Taxable terminal dues added ONCE to this month's TDS computation. */
  nonRecurringTaxablePaise: Paise;
  /** Total terminal dues paid in cash. */
  totalPayoutPaise: Paise;
  lastDrawnWagesPaise: Paise;
}

export function computeSettlementDues(args: {
  snapshot: EmployeeSnapshot;
  lastDayOfServiceIso: string;
  policy: PayrollPolicy;
  gratuityPack: RulePack<GratuityPayload>;
  wagesPack: RulePack<WagesPayload>;
  fullMonthlyWageItems: readonly WageItem[];
  fullMonthlyS19SalaryInputs: ReadonlyArray<{ character: string; amountPaise: bigint }>;
}): SettlementDuesResult {
  const { snapshot, lastDayOfServiceIso, policy, gratuityPack, wagesPack } = args;
  const lines: PayrollLine[] = [];
  const exceptions: PayrollException[] = [];
  let nonRecurringTaxablePaise = ZERO;
  let totalPayoutPaise = ZERO;

  const lastDrawnWages = computeStatutoryWages([...args.fullMonthlyWageItems], wagesPack).statutoryWagesPaise;
  const s19Monthly = computeSalaryForS19_2bPaise(
    args.fullMonthlyS19SalaryInputs.map((it) => ({
      character: it.character,
      amountPaise: it.amountPaise,
      daProvidedUnderTerms: gratuityPack.payload.daFormsPartOfRetirementBenefits !== false,
    })),
  );
  const avgS19Monthly =
    snapshot.gratuity.avgMonthlySalaryLast10MonthsS19Paise !== undefined
      ? BigInt(snapshot.gratuity.avgMonthlySalaryLast10MonthsS19Paise)
      : s19Monthly;
  const completedYears = completedCalendarYears(snapshot.joinDate, lastDayOfServiceIso);

  // ── Gratuity (CoSS ss.53–54, Rule 33 + ITA 2025 s.19(1) Sl.5/6 tax exemption) ──
  if (snapshot.gratuity.eligible) {
    if (lastDayOfServiceIso < snapshot.joinDate) {
      exceptions.push({
        code: 'GRATUITY_NOT_ELIGIBLE',
        severity: 'WARNING',
        message: `Settlement run: gratuity not payable (exit ${lastDayOfServiceIso} precedes join ${snapshot.joinDate}).`,
      });
    } else {
      const entitlement = computeGratuityEntitlementV2({
        joinDate: snapshot.joinDate,
        exitDateInclusive: lastDayOfServiceIso,
        terminationReason: snapshot.gratuity.terminationReason ?? 'RETIREMENT_OR_RESIGNATION',
        isWorkingJournalist: snapshot.gratuity.isWorkingJournalist === true,
        wageMode: 'MONTHLY_RATED',
        wagesLastDrawnMonthlyPaise: lastDrawnWages,
        statutoryMaxPaise: gratuityPack.payload.taxFreeCapPaise,
        numeratorDaysPerYear: gratuityPack.payload.numeratorDays,
        daysDivisorMonthly: gratuityPack.payload.daysInMonth,
        regularEligibilityYears: gratuityPack.payload.eligibilityYears,
        fteRulesEffectiveForExitFromIso: '2025-11-21',
        fteRoundingMode: 'RULE_33_ADDITIONAL_YEAR',
      });
      if (entitlement.eligible && entitlement.netGratuityPayablePaise > 0n) {
        const payout = entitlement.netGratuityPayablePaise;
        const priorGrat = BigInt(snapshot.gratuity.priorGratuityExemptionPaise ?? 0);
        const mode = gratuityPack.payload.gratuityTaxSlabMode ?? 'SL5_STATUTORY';
        const taxDed =
          mode === 'SL6_OTHER'
            ? computeGratuityTaxDeductionSl6Paise({
                actualGratuityReceivedPaise: payout,
                avgTenMonthSalaryS19_2bPaise: avgS19Monthly,
                completedYearsOfService: entitlement.completedCalendarYears,
                notifiedLimitPaise: gratuityPack.payload.taxFreeCapPaise,
                priorGratuityExemptionAllowedEarlierPaise: priorGrat,
              })
            : computeGratuityTaxDeductionSl5Paise({
                actualGratuityReceivedPaise: payout,
                statutoryGratuityFormulaAmountPaise: entitlement.unroundedFormulaAmountPaise,
                notifiedLimitPaise: gratuityPack.payload.taxFreeCapPaise,
                priorExemptionAllowedInEarlierYearsPaise: priorGrat,
                applyLifetimeCap: true,
              });
        const taxableGrat = taxDed.taxableGratuityPaise > 0n ? taxDed.taxableGratuityPaise : 0n;
        nonRecurringTaxablePaise = (nonRecurringTaxablePaise + taxableGrat) as Paise;
        totalPayoutPaise = (totalPayoutPaise + payout) as Paise;
        lines.push({
          code: 'GRATUITY',
          name: 'Gratuity (full and final)',
          kind: 'EARNING',
          amountPaise: paise(payout),
          trace: {
            rule: 'GRATUITY.payout',
            rulePack: { code: gratuityPack.code, version: gratuityPack.version },
            formula: `round(lastDrawnWages × ${gratuityPack.payload.numeratorDays} / ${gratuityPack.payload.daysInMonth} × creditedYears), capped at statutory maximum`,
            inputs: {
              lastDrawnWagesPaise: lastDrawnWages.toString(),
              yearsOfService: snapshot.gratuity.yearsOfService,
              ...entitlement.traceInputs,
              unroundedFormulaAmountPaise: entitlement.unroundedFormulaAmountPaise.toString(),
              amountAfterStatutoryCapPaise: entitlement.amountAfterStatutoryCapPaise.toString(),
              statutoryMaxAppliedPaise: entitlement.statutoryMaxAppliedPaise.toString(),
              gratuityTaxMode: mode,
              s19SalaryBaseMonthlyPaise: s19Monthly.toString(),
              avg10MonthS19SalaryUsedPaise: avgS19Monthly.toString(),
              s19TaxExemptionPaise: taxDed.deductionPaise.toString(),
              taxableGratuityPaise: taxableGrat.toString(),
            },
            notes: [
              'Terminal gratuity payout at separation - not a monthly provision.',
              ...entitlement.notes,
              ...entitlement.warnings,
              ...(snapshot.gratuity.avgMonthlySalaryLast10MonthsS19Paise === undefined && taxableGrat > 0n
                ? ['10-month average salary not supplied on snapshot — current month s.19(2)(b) basic+DA used for the tax deduction (supply avgMonthlySalaryLast10MonthsS19Paise for exact 10-month average).']
                : []),
            ],
          },
        });
      } else {
        exceptions.push({
          code: 'GRATUITY_NOT_ELIGIBLE',
          severity: 'WARNING',
          message: `Settlement run: gratuity not payable (${entitlement.ineligibilityReason ?? 'service below statutory eligibility threshold'}; join ${snapshot.joinDate}, exit ${lastDayOfServiceIso}).`,
        });
      }
    }
  }

  // ── Leave encashment (payout + ITA 2025 s.19(1) Sl.14 tax deduction) ──
  const leaveDays = snapshot.leaveEncashmentDays ?? snapshot.leaveBalanceDays ?? null;
  if (leaveDays !== null && leaveDays !== undefined && Number(leaveDays) > 0) {
    const leavePayout = fromDecimal(
      toDecimal(lastDrawnWages).mul(Number(leaveDays)).div(policy.lopDivisor),
      RoundingMode.HALF_UP,
    );
    const notifiedLimit = gratuityPack.payload.leaveEncashmentTaxFreeLimitPaise ?? rupeesToPaise('2500000');
    const priorLeave = BigInt(snapshot.gratuity.priorLeaveEncashmentExemptionPaise ?? 0);
    const taxDed = computeLeaveEncashmentTaxDeductionSl14Paise({
      actualLeaveEncashmentReceivedPaise: BigInt(leavePayout),
      avgMonthlySalaryLast10MonthsS19_2bPaise: avgS19Monthly,
      unutilizedEarnedLeaveDays: Number(leaveDays),
      completedYearsOfActualService: completedYears,
      notifiedLimitPaise: notifiedLimit,
      priorLeaveEncashmentExemptionAllowedEarlierPaise: priorLeave,
    });
    const taxableLeave = taxDed.taxableLeaveEncashmentPaise > 0n ? taxDed.taxableLeaveEncashmentPaise : 0n;
    nonRecurringTaxablePaise = (nonRecurringTaxablePaise + taxableLeave) as Paise;
    totalPayoutPaise = (totalPayoutPaise + BigInt(leavePayout)) as Paise;
    lines.push({
      code: 'LEAVE_ENCASHMENT',
      name: 'Leave Encashment (full and final)',
      kind: 'EARNING',
      amountPaise: leavePayout,
      trace: {
        rule: 'SETTLEMENT.leaveEncashment',
        formula: 'wages / ' + policy.lopDivisor + ' x leaveDays',
        inputs: {
          lastDrawnWagesPaise: lastDrawnWages.toString(),
          leaveDays: Number(leaveDays),
          divisor: policy.lopDivisor,
          s19TaxDeductionPaise: taxDed.deductionPaise.toString(),
          taxableLeaveEncashmentPaise: taxableLeave.toString(),
          cappedEarnedLeaveDays: taxDed.cappedEarnedLeaveDays.toString(),
          notifiedLimitPaise: notifiedLimit.toString(),
        },
        notes: [
          'Terminal leave encashment on separation; taxable portion after s.19(1) Table Sl.14 is withheld under TDS.',
          `Tax deduction parts (paise): ${JSON.stringify(taxDed.parts, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))}`,
        ],
      },
    });
  } else if (leaveDays === null || leaveDays === undefined) {
    exceptions.push({
      code: 'LEAVE_ENCASHMENT_DATA_MISSING',
      severity: 'WARNING',
      message:
        'Settlement run: leave-balance days not supplied - leave encashment was not computed. ' +
        'Supply leaveEncashmentDays on the snapshot before approving.',
    });
  }

  // ── Notice pay (salary in lieu of notice — fully taxable, no s.19 relief) ──
  const noticeDays = snapshot.noticePayDays ?? snapshot.noticePeriodDays ?? null;
  if (noticeDays !== null && noticeDays !== undefined && Number(noticeDays) > 0) {
    const noticePayout = fromDecimal(
      toDecimal(lastDrawnWages).mul(Number(noticeDays)).div(policy.lopDivisor),
      RoundingMode.HALF_UP,
    );
    nonRecurringTaxablePaise = (nonRecurringTaxablePaise + BigInt(noticePayout)) as Paise;
    totalPayoutPaise = (totalPayoutPaise + BigInt(noticePayout)) as Paise;
    lines.push({
      code: 'NOTICE_PAY',
      name: 'Notice Pay (full and final)',
      kind: 'EARNING',
      amountPaise: noticePayout,
      trace: {
        rule: 'SETTLEMENT.noticePay',
        formula: 'wages / ' + policy.lopDivisor + ' x noticeDays',
        inputs: {
          lastDrawnWagesPaise: lastDrawnWages.toString(),
          noticeDays: Number(noticeDays),
          divisor: policy.lopDivisor,
          taxableNoticePayPaise: BigInt(noticePayout).toString(),
        },
        notes: ['Notice pay in lieu of notice period — salary income taxable in full.'],
      },
    });
  } else if (noticeDays === null || noticeDays === undefined) {
    exceptions.push({
      code: 'NOTICE_PAY_DATA_MISSING',
      severity: 'WARNING',
      message:
        'Settlement run: notice pay days not recorded for this employee - notice pay was not computed. ' +
        'Record notice pay days on the settlement run (0 if notice was served) before approving.',
    });
  }

  return { lines, exceptions, nonRecurringTaxablePaise, totalPayoutPaise, lastDrawnWagesPaise: lastDrawnWages };
}
