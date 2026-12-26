/**
 * Bridge from snapshot perquisite / LTA evidence to the pure V2 Rule 15 & Rule 278
 * valuation functions (F-33, F-37).
 *
 * Crucial payroll distinction:
 *   - Perquisites are NON-CASH benefits. They increase taxable salary for TDS
 *     (s.17(1)/(2) — income under head "Salaries"), but they are NOT paid in
 *     cash, so they must never be emitted as EARNING lines (which would inflate
 *     `grossPaise`, `netPaise` or wage lines). They are emitted as
 *     INFORMATIONAL lines with their computed value and full trace, and their
 *     taxable value enters TDS separately (recurring monthly vs once-only).
 *   - LTA is an EXEMPTION (Schedule III Sl.8, OLD regime only per s.202(2)(a)(i))
 *     bounded by actual fare caps and journey-block rules. It reduces taxable
 *     salary ONCE in the current period (never multiplied over remaining
 *     months).
 */
import { Decimal, paise, type Paise } from '@hrms/money';
import { parseRatePpm } from './v2/rational.js';
import {
  CAR_RATES_1962_RULE3,
  CAR_RATES_2026_RULE15,
  computeAccommodationPerquisitePaise,
  computeEsopFmvPaise,
  computeFoodPerquisitePaise,
  computeGiftTaxableThisMonthPaise,
  computeLoanPerquisitePaise,
  computeLtaExemptionRule278Paise,
  computeMovableAssetTransferPerquisitePaise,
  computeMovableAssetUsePerquisitePaise,
  computeMotorCarPerquisiteMonthlyPaise,
} from './v2/perquisites.js';
import type { LtaClaimInput, PerquisiteInput } from './types.js';
import type { RulePack, TdsPayload } from './rulepacks.js';
import type { PayrollException, PayrollLine } from './types.js';

export interface PerquisitesBridgeResult {
  /** Perquisite value expected each month in future months too (projected over remaining months). */
  recurringMonthlyPaise: Paise;
  /** One-off perquisite taxable value in the current period only (counted ONCE). */
  oneTimeTaxablePaise: Paise;
  /** Total perquisite value valued this period (for trace/summary). */
  totalValuedThisPeriodPaise: Paise;
  lines: PayrollLine[];
  exceptions: PayrollException[];
}

export interface LtaBridgeResult {
  /** Exemption reducing current-period projected taxable salary ONCE (never projected). */
  exemptThisPeriodPaise: Paise;
  lines: PayrollLine[];
  exceptions: PayrollException[];
}

const ZERO = paise(0);
const asPaise = (n: bigint): Paise => paise(n);

function infoLine(code: string, name: string, amountPaise: Paise, rule: string, formula: string, inputs: Record<string, string | number | null>, notes: string[]): PayrollLine {
  return {
    code,
    name,
    kind: 'INFORMATIONAL',
    amountPaise,
    trace: {
      rule,
      formula,
      inputs,
      notes,
    },
  };
}

export function computePerquisitesBridge(
  items: readonly PerquisiteInput[],
  ctx: { financialYear: string; regime: 'NEW' | 'OLD'; pack: RulePack<TdsPayload> },
): PerquisitesBridgeResult {
  let recurringMonthlyPaise = ZERO;
  let oneTimeTaxablePaise = ZERO;
  let totalValuedThisPeriodPaise = ZERO;
  const lines: PayrollLine[] = [];
  const exceptions: PayrollException[] = [];

  const packYear: 'FY2025_26_1961' | 'TY2026_27_2025' =
    ctx.financialYear === '2025-26' ? 'FY2025_26_1961' : 'TY2026_27_2025';
  const giftThreshold = ctx.pack.payload.exemptions.GIFT.annualCapPaise ?? (ctx.financialYear === '2025-26' ? 500_000n : 1_500_000n);
  const mealCap = ctx.financialYear === '2025-26' ? 5_000n : 20_000n; // ₹50 (FY25-26) vs ₹200 (TY26-27) per meal — primary rules

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    switch (item.kind) {
      case 'FOOD': {
        const r = computeFoodPerquisitePaise({
          mode: item.mode,
          costToEmployerPaise: item.costToEmployerPaise,
          recoveredFromEmployeePaise: item.recoveredFromEmployeePaise,
          qualifyingMealsCount: item.qualifyingMealsCount,
          packPerMealLimitPaise: mealCap,
          regime: ctx.regime,
          packYear,
        });
        recurringMonthlyPaise = asPaise(BigInt(recurringMonthlyPaise) + r.netTaxablePerquisitePaise);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + r.netTaxablePerquisitePaise);
        lines.push(
          infoLine(`PERQUISITE_FOOD_${i}`, 'Meal Perquisite Value (Rule 15)', asPaise(r.netTaxablePerquisitePaise), 'Rule15.Food', 'netCost − meal relief (non-cash; TDS only, never paid in cash)', {
            mode: item.mode,
            packPerMealLimitPaise: mealCap.toString(),
            qualifyingMealsCount: item.qualifyingMealsCount,
            netTaxablePerquisitePaise: r.netTaxablePerquisitePaise.toString(),
          }, [r.basisNote]),
        );
        break;
      }
      case 'GIFT': {
        const r = computeGiftTaxableThisMonthPaise({
          ytdGiftValueBeforePaise: item.ytdGiftValueBeforePaise,
          thisMonthGiftValuePaise: item.thisMonthGiftValuePaise,
          thresholdPaise: giftThreshold,
          isCashOrCashConvertible: item.isCashOrCashConvertible,
        });
        oneTimeTaxablePaise = asPaise(BigInt(oneTimeTaxablePaise) + r.taxableGiftValuePaise);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + r.taxableGiftValuePaise);
        lines.push(
          infoLine(`PERQUISITE_GIFT_${i}`, 'Gift Perquisite Value (Rule 15 cliff)', asPaise(r.taxableGiftValuePaise), 'Rule15.Gift', 'cumulative chronological cliff true-up (once-only this period)', {
            cumulativeGiftValuePaise: r.cumulativeGiftValuePaise.toString(),
            thresholdPaise: giftThreshold.toString(),
            taxableGiftValuePaise: r.taxableGiftValuePaise.toString(),
          }, [
            'Rule 15 Table IV Sl.4 / 1962 Rule 3(7)(iv): gifts strictly below the annual threshold are exempt; at/above it the entire annual gift value is taxable (YTD true-up included once).',
          ]),
        );
        if (r.thresholdCrossedCumulativeTaxablePaise) {
          exceptions.push({
            code: 'GIFT_THRESHOLD_CROSSED',
            severity: 'WARNING',
            message: `Cumulative gifts crossed the ${giftThreshold.toString()} paise threshold; prior months' exempt gifts become taxable (adjusted in this month's TDS projection via chronological YTD true-up).`,
          });
        }
        break;
      }
      case 'LOAN': {
        const ratePpm = parseRatePpm(item.sbiAnnualRate);
        const r = computeLoanPerquisitePaise({
          monthlyMaxOutstandingBalancesPaise: [BigInt(item.monthEndMaxOutstandingBalancePaise)],
          sbiAnnualRateForPurposePpm: ratePpm,
          interestActuallyPaidByEmployeePaise: BigInt(item.interestPaidThisMonthPaise),
          aggregateLoanAmountPaise: BigInt(item.aggregateLoanAmountPaise),
          isSpecifiedDiseaseMedicalLoan: item.isSpecifiedDiseaseMedicalLoan === true,
          reimbursedByMedicalInsurancePaise: BigInt(item.reimbursedByMedicalInsurancePaise ?? 0),
        });
        recurringMonthlyPaise = asPaise(BigInt(recurringMonthlyPaise) + r.netTaxablePerquisitePaise);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + r.netTaxablePerquisitePaise);
        lines.push(
          infoLine(`PERQUISITE_LOAN_${i}`, 'Concessional Loan Interest Perquisite (Rule 15 Sl.1)', asPaise(r.netTaxablePerquisitePaise), 'Rule15.Loan', 'balance × SBI rate ÷ 12 − interest paid (recurring monthly)', {
            balancePaise: item.monthEndMaxOutstandingBalancePaise.toString(),
            sbiAnnualRate: item.sbiAnnualRate,
            grossInterestImputedPaise: r.grossInterestImputedPaise.toString(),
            netTaxablePerquisitePaise: r.netTaxablePerquisitePaise.toString(),
          }, [
            'Rule 15 Table IV Sl.1: imputed interest on month-end maximum outstanding balance less interest paid. ₹2,00,000 aggregate / Rule 18 medical thresholds applied; valued for current month and projected over remaining months.',
          ]),
        );
        break;
      }
      case 'CAR': {
        const r = computeMotorCarPerquisiteMonthlyPaise({
          packRates: packYear === 'TY2026_27_2025' ? CAR_RATES_2026_RULE15 : CAR_RATES_1962_RULE3,
          ownership: item.ownership,
          isEv: item.isEv,
          engineCc: item.engineCc,
          usage: item.usage,
          employerBearsRunningExpense: item.employerBearsRunningExpense,
          chauffeurProvided: item.chauffeurProvided,
          monthsInPeriod: 1,
          ...(item.monthlyRunningExpensePaise !== undefined ? { monthlyRunningExpensePaise: BigInt(item.monthlyRunningExpensePaise) } : {}),
          ...(item.monthlyOfficialActualExpensePaise !== undefined ? { monthlyOfficialActualExpensePaise: BigInt(item.monthlyOfficialActualExpensePaise) } : {}),
        });
        recurringMonthlyPaise = asPaise(BigInt(recurringMonthlyPaise) + r.netTaxablePerquisitePaise);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + r.netTaxablePerquisitePaise);
        lines.push(
          infoLine(`PERQUISITE_CAR_${i}`, 'Motor Car Perquisite (Rule 15 / Rule 3)', asPaise(r.netTaxablePerquisitePaise), 'Rule15.MotorCar', 'Table II monthly car value (non-cash; TDS only)', {
            packYear,
            engineCc: item.engineCc,
            isEv: item.isEv ? 1 : 0,
            netTaxablePerquisitePaise: r.netTaxablePerquisitePaise.toString(),
          }, [r.note]),
        );
        break;
      }
      case 'ACCOMMODATION': {
        const r = computeAccommodationPerquisitePaise({
          provider: item.provider,
          ownedByEmployer: item.ownedByEmployer,
          govtLicenseFeePaise: BigInt(item.govtLicenseFeePaise),
          population2011: item.population2011,
          leaseRentPaidByEmployerPaise: BigInt(item.leaseRentPaidByEmployerPaise),
          salaryForOccupiedPeriodPaise: BigInt(item.salaryForOccupiedPeriodPaise),
          salaryForFullTaxYearPaise: BigInt(item.salaryForFullTaxYearPaise),
          isHotel: item.isHotel,
          isFurnished: item.isFurnished,
          furnitureCostPaise: BigInt(item.furnitureCostPaise),
          furnitureHireChargesPaise: BigInt(item.furnitureHireChargesPaise),
          occupiedDaysInYear: item.occupiedDaysInYear,
          occupiedOnTransferAtNewPlaceDays: item.occupiedOnTransferAtNewPlaceDays,
          rentRecoveredFromEmployeePaise: BigInt(item.rentRecoveredFromEmployeePaise),
        });
        recurringMonthlyPaise = asPaise(BigInt(recurringMonthlyPaise) + r.netTaxablePerquisitePaise);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + r.netTaxablePerquisitePaise);
        lines.push(
          infoLine(`PERQUISITE_ACCOMMODATION_${i}`, 'Accommodation Perquisite (Rule 15 Table I)', asPaise(r.netTaxablePerquisitePaise), 'Rule15.Accommodation', 'unfurnished value + furniture − recovery (recurring monthly)', {
            unfurnishedBasePaise: r.unfurnishedBasePaise.toString(),
            furnitureAdditionPaise: r.furnitureAdditionPaise.toString(),
            netTaxablePerquisitePaise: r.netTaxablePerquisitePaise.toString(),
          }, ['Rule 15(2) Table I / 1962 Rule 3(1); caller supplies Rule 15(8)(k) salary for occupied period.']),
        );
        break;
      }
      case 'MOVABLE_ASSET_USE': {
        const net = computeMovableAssetUsePerquisitePaise({
          assetKind: item.assetKind,
          assetCostPaise: BigInt(item.assetCostPaise),
          ...(item.monthlyRentPaidByEmployerPaise !== undefined ? { monthlyRentPaidByEmployerPaise: BigInt(item.monthlyRentPaidByEmployerPaise) } : {}),
          ownedByEmployer: item.ownedByEmployer,
          occupiedMonths: 1,
          recoveredFromEmployeePaise: BigInt(item.recoveredFromEmployeePaise),
          packYear,
        });
        recurringMonthlyPaise = asPaise(BigInt(recurringMonthlyPaise) + net);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + net);
        lines.push(
          infoLine(`PERQUISITE_ASSET_USE_${i}`, 'Movable Asset Use Perquisite', asPaise(net), 'Rule15.AssetUse', '10% p.a. cost or hire rent less recovery (monthly)', {
            assetKind: item.assetKind,
            packYear,
            netTaxablePerquisitePaise: net.toString(),
          }, [net === 0n ? 'Excluded asset class (laptop/computer, or tablets/mobile phones under Rule 15 TY 2026-27) or fully recovered.' : 'Recurring monthly asset-use value.']),
        );
        break;
      }
      case 'MOVABLE_ASSET_TRANSFER': {
        const r = computeMovableAssetTransferPerquisitePaise({
          assetClass: item.assetClass,
          actualCostToEmployerPaise: BigInt(item.actualCostToEmployerPaise),
          completedYearsUsedByEmployer: item.completedYearsUsedByEmployer,
          saleConsiderationPaidByEmployeePaise: BigInt(item.saleConsiderationPaidByEmployeePaise),
        });
        oneTimeTaxablePaise = asPaise(BigInt(oneTimeTaxablePaise) + r.netTaxablePerquisitePaise);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + r.netTaxablePerquisitePaise);
        lines.push(
          infoLine(`PERQUISITE_ASSET_TRANSFER_${i}`, 'Movable Asset Transfer Perquisite', asPaise(r.netTaxablePerquisitePaise), 'Rule15.AssetTransfer', 'WDV after wear-and-tear − sale consideration (once)', {
            wdvAfterWearAndTearPaise: r.wdvAfterWearAndTearPaise.toString(),
            netTaxablePerquisitePaise: r.netTaxablePerquisitePaise.toString(),
          }, ['Rule 15 Table IV Sl.8 / 1962 Rule 3(7)(viii): 50% electronics / 20% car WDV, 10% SLM others. Counted once in this period.']),
        );
        break;
      }
      case 'ESOP': {
        const fmvInput = item.fmv;
        const fmv = computeEsopFmvPaise({
          listing: fmvInput.listing,
          exerciseDateIso: fmvInput.exerciseDateIso,
          ...(fmvInput.openPricePaise !== undefined ? { openPricePaise: BigInt(fmvInput.openPricePaise) } : {}),
          ...(fmvInput.closePricePaise !== undefined ? { closePricePaise: BigInt(fmvInput.closePricePaise) } : {}),
          ...(fmvInput.exchanges ? { exchanges: fmvInput.exchanges.map((e) => ({ openPricePaise: BigInt(e.openPricePaise), closePricePaise: BigInt(e.closePricePaise), volumeShares: e.volumeShares })) } : {}),
          ...(fmvInput.priorTradingRecords ? { priorTradingRecords: fmvInput.priorTradingRecords.map((r) => ({ dateIso: r.dateIso, exchangeId: r.exchangeId, closePricePaise: BigInt(r.closePricePaise), volumeShares: r.volumeShares })) } : {}),
          ...(fmvInput.merchantBankerValuePaise !== undefined ? { merchantBankerValuePaise: BigInt(fmvInput.merchantBankerValuePaise) } : {}),
          ...(fmvInput.merchantBankerValuationDateIso !== undefined ? { merchantBankerValuationDateIso: fmvInput.merchantBankerValuationDateIso } : {}),
        });
        const diff = fmv - BigInt(item.exercisePricePerSharePaise);
        const net = diff > 0n ? diff * BigInt(Math.max(0, Math.trunc(item.shares))) : 0n;
        oneTimeTaxablePaise = asPaise(BigInt(oneTimeTaxablePaise) + net);
        totalValuedThisPeriodPaise = asPaise(BigInt(totalValuedThisPeriodPaise) + net);
        lines.push(
          infoLine(`PERQUISITE_ESOP_${i}`, 'ESOP Perquisite at Exercise (Rule 15(6))', asPaise(net), 'Rule15.ESOP', '(FMV − exercise price) × shares (once at exercise)', {
            shares: Math.trunc(item.shares),
            fmvPerSharePaise: fmv.toString(),
            exercisePricePerSharePaise: item.exercisePricePerSharePaise.toString(),
            netTaxablePerquisitePaise: net.toString(),
          }, ['Rule 15(6) / 15(8)(l) FMV on exercise date (listed open/close or volume-weighted exchange rules, unlisted merchant-banker valuation within 180 days). Taxed once at exercise.']),
        );
        break;
      }
      default: {
        const _never: never = item;
        throw new Error(`Unsupported perquisite kind ${JSON.stringify(_never)}`);
      }
    }
  }

  return { recurringMonthlyPaise, oneTimeTaxablePaise, totalValuedThisPeriodPaise, lines, exceptions };
}

export function computeLtaBridge(
  claims: readonly LtaClaimInput[],
  ctx: { regime: 'NEW' | 'OLD' },
): LtaBridgeResult {
  let exemptThisPeriodPaise = ZERO;
  const lines: PayrollLine[] = [];
  const exceptions: PayrollException[] = [];

  for (let i = 0; i < claims.length; i++) {
    const c = claims[i]!;
    const r = computeLtaExemptionRule278Paise({
      regime: ctx.regime,
      ltcReceivedPaise: BigInt(c.ltaComponentIncludedPaise),
      actualTravelCostIncurredPaise: BigInt(c.actualTravelCostIncurredPaise),
      journeyMode: c.journeyMode,
      shortestRouteFareCapPaise: BigInt(c.shortestRouteFareCapPaise),
      ...(c.shortestDistanceKm !== undefined ? { shortestDistanceKm: c.shortestDistanceKm } : {}),
      journeysUsedInCurrentFourYearBlock: c.journeysUsedInCurrentFourYearBlock,
      isCarryOverJourneyInFirstYearOfNextBlock: c.isCarryOverJourneyInFirstYearOfNextBlock === true,
      calendarYearOfJourney: c.calendarYearOfJourney,
    });
    const allowed = new Decimal(r.exemptPaise).lessThan(toNumDecimal(BigInt(c.ltaComponentIncludedPaise))) ? r.exemptPaise : BigInt(c.ltaComponentIncludedPaise);
    exemptThisPeriodPaise = asPaise(BigInt(exemptThisPeriodPaise) + allowed);
    lines.push(
      infoLine(`LTA_CLAIM_${i}`, 'LTA Exemption (Rule 278)', asPaise(allowed), 'Rule278.LTA', 'min(LTC included, actual incurred, fare cap) subject to block slot — OLD regime only', {
        regime: ctx.regime,
        calendarYearOfJourney: c.calendarYearOfJourney,
        exemptPaise: r.exemptPaise.toString(),
        allowedAgainstComponentPaise: allowed.toString(),
      }, [r.reason]),
    );
    if (r.exemptPaise === 0n) {
      exceptions.push({
        code: 'LTA_CLAIM_NOT_EXEMPT',
        severity: 'WARNING',
        message: `LTA claim #${i + 1} not exempt: ${r.reason}.`,
      });
    }
  }

  return { exemptThisPeriodPaise, lines, exceptions };
}

function toNumDecimal(n: bigint): Decimal {
  return new Decimal(n.toString());
}



// ───────────────── Input parser/validator shared by API & assembler ─────────────────
// Accepts JSON whose `...Paise` fields are non-negative integer STRINGS (never JSON
// numbers) and returns typed objects with `bigint` `Paise` fields — the exact
// shapes `computePerquisitesBridge` / `computeLtaBridge` expect.

const FOOD_MODES = new Set([
  'OFFICE_WORKING_HOURS_MEAL', 'PAID_VOUCHER_EATING_JOINT', 'CASH_MEAL_ALLOWANCE',
  'TEA_OR_SNACKS_WORKING_HOURS', 'REMOTE_OR_OFFSHORE_WORKING_HOURS_MEAL', 'OTHER_FOOD',
]);
const JOURNEY_MODES = new Set(['AIR', 'RAIL_CONNECTED_NON_AIR', 'NO_RAIL_PUBLIC_TRANSPORT', 'NO_RAIL_NO_PUBLIC_TRANSPORT']);

export function parsePerquisiteAndLtaItems(items: unknown): {
  perquisites: PerquisiteInput[];
  ltaClaims: LtaClaimInput[];
  errors: string[];
} {
  const perquisites: PerquisiteInput[] = [];
  const ltaClaims: LtaClaimInput[] = [];
  const errors: string[] = [];
  if (!Array.isArray(items)) return { perquisites, ltaClaims, errors: ['items must be an array'] };
  if (items.length > 200) return { perquisites, ltaClaims, errors: ['items must contain at most 200 entries'] };

  const asObj = (v: unknown): Record<string, unknown> => v as Record<string, unknown>;
  const money = (o: Record<string, unknown>, k: string, req: boolean, tag: string): bigint => {
    const v = o[k];
    if (v === undefined || v === null) {
      if (req) errors.push(`${tag}: ${k} is required (integer paise string)`);
      return 0n;
    }
    if (typeof v === 'bigint') return v >= 0n ? v : (errors.push(`${tag}: ${k} must be >= 0`), 0n);
    if (typeof v !== 'string' || !/^\d+$/.test(v.trim())) {
      errors.push(`${tag}: ${k} must be a non-negative integer paise string`);
      return 0n;
    }
    return BigInt(v.trim());
  };
  const intN = (o: Record<string, unknown>, k: string, req: boolean, min: number, tag: string): number => {
    const v = o[k];
    if (v === undefined || v === null) {
      if (req) errors.push(`${tag}: ${k} is required (integer >= ${min})`);
      return 0;
    }
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min) {
      errors.push(`${tag}: ${k} must be an integer >= ${min}`);
      return min;
    }
    return v;
  };
  const boolO = (o: Record<string, unknown>, k: string, def: boolean, tag: string): boolean => {
    const v = o[k];
    if (v === undefined || v === null) return def;
    if (typeof v !== 'boolean') { errors.push(`${tag}: ${k} must be boolean`); return def; }
    return v;
  };
  const enumV = (o: Record<string, unknown>, k: string, allowed: string[], tag: string): string => {
    const v = String(o[k] ?? '');
    if (!allowed.includes(v)) errors.push(`${tag}: ${k} must be one of ${allowed.join(', ')}`);
    return v;
  };
  const isoDate = (o: Record<string, unknown>, k: string, tag: string): string => {
    const v = String(o[k] ?? '');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) errors.push(`${tag}: ${k} must be YYYY-MM-DD`);
    return v;
  };
  const P = (n: bigint): Paise => paise(n);

  items.forEach((raw, index) => {
    const tag = `items[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`${tag}: must be an object`);
      return;
    }
    const o = asObj(raw);
    const kind = String(o['kind'] ?? '');
    switch (kind) {
      case 'FOOD':
        perquisites.push({
          kind: 'FOOD',
          mode: enumV(o, 'mode', [...FOOD_MODES], tag) as Extract<PerquisiteInput, { kind: 'FOOD' }>['mode'],
          costToEmployerPaise: P(money(o, 'costToEmployerPaise', true, tag)),
          recoveredFromEmployeePaise: P(money(o, 'recoveredFromEmployeePaise', true, tag)),
          qualifyingMealsCount: intN(o, 'qualifyingMealsCount', true, 0, tag),
        });
        break;
      case 'GIFT':
        perquisites.push({
          kind: 'GIFT',
          ytdGiftValueBeforePaise: P(money(o, 'ytdGiftValueBeforePaise', true, tag)),
          thisMonthGiftValuePaise: P(money(o, 'thisMonthGiftValuePaise', true, tag)),
          ...(o['isCashOrCashConvertible'] !== undefined ? { isCashOrCashConvertible: boolO(o, 'isCashOrCashConvertible', false, tag) } : {}),
        });
        break;
      case 'LOAN': {
        const rate = String(o['sbiAnnualRate'] ?? '');
        if (!/^\d+(\.\d+)?$/.test(rate)) {
          errors.push(`${tag}: sbiAnnualRate must be a non-negative decimal string (e.g. "0.09")`);
        } else {
          try {
            const ppm = parseRatePpm(rate);
            if (ppm < 0n || ppm > 1_000_000n) errors.push(`${tag}: sbiAnnualRate must be <= 1 (100%)`);
          } catch { errors.push(`${tag}: sbiAnnualRate not parseable`); }
        }
        perquisites.push({
          kind: 'LOAN',
          monthEndMaxOutstandingBalancePaise: P(money(o, 'monthEndMaxOutstandingBalancePaise', true, tag)),
          sbiAnnualRate: rate,
          interestPaidThisMonthPaise: P(money(o, 'interestPaidThisMonthPaise', true, tag)),
          aggregateLoanAmountPaise: P(money(o, 'aggregateLoanAmountPaise', true, tag)),
          ...(o['isSpecifiedDiseaseMedicalLoan'] !== undefined ? { isSpecifiedDiseaseMedicalLoan: boolO(o, 'isSpecifiedDiseaseMedicalLoan', false, tag) } : {}),
          ...(o['reimbursedByMedicalInsurancePaise'] !== undefined ? { reimbursedByMedicalInsurancePaise: P(money(o, 'reimbursedByMedicalInsurancePaise', false, tag)) } : {}),
        });
        break;
      }
      case 'CAR':
        perquisites.push({
          kind: 'CAR',
          ownership: enumV(o, 'ownership', ['EMPLOYER', 'EMPLOYEE'], tag) as 'EMPLOYER' | 'EMPLOYEE',
          isEv: boolO(o, 'isEv', false, tag),
          engineCc: intN(o, 'engineCc', true, 0, tag),
          usage: enumV(o, 'usage', ['OFFICIAL_ONLY_WITH_LOGS', 'PRIVATE_ONLY_EMPLOYER_EXP', 'MIXED'], tag) as Extract<PerquisiteInput, { kind: 'CAR' }>['usage'],
          employerBearsRunningExpense: boolO(o, 'employerBearsRunningExpense', false, tag),
          chauffeurProvided: boolO(o, 'chauffeurProvided', false, tag),
          ...(o['monthlyRunningExpensePaise'] !== undefined ? { monthlyRunningExpensePaise: P(money(o, 'monthlyRunningExpensePaise', false, tag)) } : {}),
          ...(o['monthlyOfficialActualExpensePaise'] !== undefined ? { monthlyOfficialActualExpensePaise: P(money(o, 'monthlyOfficialActualExpensePaise', false, tag)) } : {}),
        });
        break;
      case 'ACCOMMODATION':
        perquisites.push({
          kind: 'ACCOMMODATION',
          provider: enumV(o, 'provider', ['GOVT', 'OTHER_EMPLOYER'], tag) as 'GOVT' | 'OTHER_EMPLOYER',
          ownedByEmployer: boolO(o, 'ownedByEmployer', false, tag),
          govtLicenseFeePaise: P(money(o, 'govtLicenseFeePaise', true, tag)),
          population2011: intN(o, 'population2011', true, 0, tag),
          leaseRentPaidByEmployerPaise: P(money(o, 'leaseRentPaidByEmployerPaise', true, tag)),
          salaryForOccupiedPeriodPaise: P(money(o, 'salaryForOccupiedPeriodPaise', true, tag)),
          salaryForFullTaxYearPaise: P(money(o, 'salaryForFullTaxYearPaise', true, tag)),
          isHotel: boolO(o, 'isHotel', false, tag),
          isFurnished: boolO(o, 'isFurnished', false, tag),
          furnitureCostPaise: P(money(o, 'furnitureCostPaise', true, tag)),
          furnitureHireChargesPaise: P(money(o, 'furnitureHireChargesPaise', true, tag)),
          occupiedDaysInYear: intN(o, 'occupiedDaysInYear', true, 0, tag),
          occupiedOnTransferAtNewPlaceDays: intN(o, 'occupiedOnTransferAtNewPlaceDays', true, 0, tag),
          rentRecoveredFromEmployeePaise: P(money(o, 'rentRecoveredFromEmployeePaise', true, tag)),
        });
        break;
      case 'MOVABLE_ASSET_USE':
        perquisites.push({
          kind: 'MOVABLE_ASSET_USE',
          assetKind: enumV(o, 'assetKind', ['LAPTOP_COMPUTER', 'TABLET', 'MOBILE_PHONE', 'OTHER_MOVABLE'], tag) as Extract<PerquisiteInput, { kind: 'MOVABLE_ASSET_USE' }>['assetKind'],
          assetCostPaise: P(money(o, 'assetCostPaise', true, tag)),
          ...(o['monthlyRentPaidByEmployerPaise'] !== undefined ? { monthlyRentPaidByEmployerPaise: P(money(o, 'monthlyRentPaidByEmployerPaise', false, tag)) } : {}),
          ownedByEmployer: boolO(o, 'ownedByEmployer', true, tag),
          recoveredFromEmployeePaise: P(money(o, 'recoveredFromEmployeePaise', true, tag)),
        });
        break;
      case 'MOVABLE_ASSET_TRANSFER':
        perquisites.push({
          kind: 'MOVABLE_ASSET_TRANSFER',
          assetClass: enumV(o, 'assetClass', ['COMPUTER_OR_ELECTRONIC', 'MOTOR_CAR', 'OTHER'], tag) as Extract<PerquisiteInput, { kind: 'MOVABLE_ASSET_TRANSFER' }>['assetClass'],
          actualCostToEmployerPaise: P(money(o, 'actualCostToEmployerPaise', true, tag)),
          completedYearsUsedByEmployer: intN(o, 'completedYearsUsedByEmployer', true, 0, tag),
          saleConsiderationPaidByEmployeePaise: P(money(o, 'saleConsiderationPaidByEmployeePaise', true, tag)),
        });
        break;
      case 'ESOP': {
        const fmvRaw = asObj(o['fmv'] ?? {});
        const listing = enumV(fmvRaw, 'listing', ['LISTED_ONE_EXCHANGE', 'LISTED_MULTIPLE_EXCHANGES', 'UNLISTED'], tag) as 'LISTED_ONE_EXCHANGE' | 'LISTED_MULTIPLE_EXCHANGES' | 'UNLISTED';
        perquisites.push({
          kind: 'ESOP',
          shares: intN(o, 'shares', true, 1, tag),
          exercisePricePerSharePaise: P(money(o, 'exercisePricePerSharePaise', true, tag)),
          fmv: {
            listing,
            exerciseDateIso: isoDate(fmvRaw, 'exerciseDateIso', tag),
            ...(fmvRaw['openPricePaise'] !== undefined ? { openPricePaise: P(money(fmvRaw, 'openPricePaise', false, tag)) } : {}),
            ...(fmvRaw['closePricePaise'] !== undefined ? { closePricePaise: P(money(fmvRaw, 'closePricePaise', false, tag)) } : {}),
            ...(Array.isArray(fmvRaw['exchanges']) ? {
              exchanges: (fmvRaw['exchanges'] as unknown[]).map((e, j) => ({
                openPricePaise: P(money(asObj(e), 'openPricePaise', true, `${tag}.exchanges[${j}]`)),
                closePricePaise: P(money(asObj(e), 'closePricePaise', true, `${tag}.exchanges[${j}]`)),
                volumeShares: intN(asObj(e), 'volumeShares', true, 0, `${tag}.exchanges[${j}]`),
              })),
            } : {}),
            ...(Array.isArray(fmvRaw['priorTradingRecords']) ? {
              priorTradingRecords: (fmvRaw['priorTradingRecords'] as unknown[]).map((r, j) => ({
                dateIso: isoDate(asObj(r), 'dateIso', `${tag}.priorTradingRecords[${j}]`),
                exchangeId: String(asObj(r)['exchangeId'] ?? ''),
                closePricePaise: P(money(asObj(r), 'closePricePaise', true, `${tag}.priorTradingRecords[${j}]`)),
                volumeShares: intN(asObj(r), 'volumeShares', true, 0, `${tag}.priorTradingRecords[${j}]`),
              })),
            } : {}),
            ...(fmvRaw['merchantBankerValuePaise'] !== undefined ? { merchantBankerValuePaise: P(money(fmvRaw, 'merchantBankerValuePaise', false, tag)) } : {}),
            ...(fmvRaw['merchantBankerValuationDateIso'] !== undefined ? { merchantBankerValuationDateIso: isoDate(fmvRaw, 'merchantBankerValuationDateIso', tag) } : {}),
          },
        });
        break;
      }
      case 'LTA_CLAIM': {
        const jm = enumV(o, 'journeyMode', [...JOURNEY_MODES], tag) as LtaClaimInput['journeyMode'];
        const cy = intN(o, 'calendarYearOfJourney', true, 2022, tag);
        ltaClaims.push({
          ltaComponentIncludedPaise: P(money(o, 'ltaComponentIncludedPaise', true, tag)),
          actualTravelCostIncurredPaise: P(money(o, 'actualTravelCostIncurredPaise', true, tag)),
          journeyMode: jm,
          shortestRouteFareCapPaise: P(money(o, 'shortestRouteFareCapPaise', true, tag)),
          ...(o['shortestDistanceKm'] !== undefined ? { shortestDistanceKm: intN(o, 'shortestDistanceKm', false, 0, tag) } : {}),
          journeysUsedInCurrentFourYearBlock: intN(o, 'journeysUsedInCurrentFourYearBlock', true, 0, tag),
          ...(o['isCarryOverJourneyInFirstYearOfNextBlock'] !== undefined ? { isCarryOverJourneyInFirstYearOfNextBlock: boolO(o, 'isCarryOverJourneyInFirstYearOfNextBlock', false, tag) } : {}),
          calendarYearOfJourney: cy,
        });
        break;
      }
      default:
        errors.push(`${tag}: unsupported kind "${kind}"`);
    }
  });

  return { perquisites, ltaClaims, errors };
}
