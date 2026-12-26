/**
 * Clean-room wage deduction waterfall — Code on Wages s.18, s.19, s.23 and
 * Wages (Central) Rules 2026 Rules 13, 16, 17, 18, 19; cross-checked with Check's
 * published negative-net & priority deduction algorithm.
 *
 * Actual DEDUCTION lines on payslip = `appliedPaise` from this function (never full requested).
 * `netPayPaise = grossPaise − statutoryLevyDeductionsPaise − Σ appliedPaise` is EXACT and >= netFloor (unless levies exceed gross).
 * Unapplied lawful non-fine amounts go to `deferredPaise` (Rule 13 carry-forward balance ledger).
 * Expired fines (>90 days, s.19(6)), fine excess over 3% (s.19(4)), and pre-employment travel advances (s.23(a))
 * go to `expiredOrWrittenOffPaise` and are NEVER carried into future deduction requests.
 */
import { toDayNum } from './civil.js';

export type S18Category =
  | 'FINE'
  | 'ABSENCE'
  | 'DAMAGE_LOSS'
  | 'ADVANCE'
  | 'ADVANCE_PRE_EMPLOYMENT_CASH'
  | 'ADVANCE_PRE_EMPLOYMENT_TRAVEL'
  | 'LOAN_WELFARE_OR_HOUSING'
  | 'COOP_SOCIETY'
  | 'S18_OTHER';

export interface DeductionRequestV2 {
  code: string;
  requestedPaise: bigint;          // scheduled this period + carried balance brought in by caller from ledger
  category: S18Category;
  priority: number;                // lower first; tie-break code ascending
  showCauseNoticeGiven?: boolean;   // Rules 16/17/18: required true for FINE, DAMAGE_LOSS, ABSENCE
  fineImpositionDate?: string;     // required for FINE to enforce s.19(6) 90-day window
  completeWagePeriod?: boolean;    // s.23(a): pre-employment cash advance only from first COMPLETE wage period (default true when undefined)
  allowPartial?: boolean;          // default true; false means apply 0 or full requested
}

export interface AppliedDeductionV2 {
  code: string;
  category: S18Category;
  requestedPaise: bigint;
  appliedPaise: bigint;
  deferredPaise: bigint;
  expiredOrWrittenOffPaise: bigint;
  reasons: string[];
}

export interface WaterfallResultV2 {
  statutoryLevyDeductionsPaise: bigint;
  appliedS18Paise: bigint;
  s18CapPaise: bigint;
  appliedTotalPaise: bigint;
  netPayPaise: bigint;
  items: AppliedDeductionV2[];
  warnings: Array<{ code: string; message: string }>;
}

export function isFineWithin90Days(impositionDate: string, paymentDate: string): boolean {
  const elapsed = toDayNum(paymentDate) - toDayNum(impositionDate);
  // s.19(6): not recovered after expiry of ninety days from day of imposition -> recoverable on day 0..90 inclusive
  return elapsed >= 0 && elapsed <= 90;
}

export function applyWageDeductionsWaterfall(args: {
  grossPaise: bigint;
  wagesPaise: bigint;              // statutory s.2(y) wages (deduction cap base)
  statutoryLevyDeductionsPaise: bigint; // TDS + PF_EE + ESI_EE + PT + LWF (other-law deductions outside s.18(2) pool)
  paymentDateIso: string;          // date deductions are made from wages — determines s.19(6) 90-day fine expiry
  netFloorPaise?: bigint;          // additional policy floor above 0 (default 0)
  capRatioPpm?: bigint;            // default 500000 (50%)
  requests: readonly DeductionRequestV2[];
}): WaterfallResultV2 {
  if (args.grossPaise < 0n || args.wagesPaise < 0n || args.statutoryLevyDeductionsPaise < 0n) {
    throw new Error('gross, wages and statutory levy deductions must be non-negative');
  }
  const capPpm = args.capRatioPpm ?? 500_000n;
  const netFloor = args.netFloorPaise !== undefined && args.netFloorPaise > 0n ? args.netFloorPaise : 0n;
  const s18CapPaise = (args.wagesPaise * capPpm) / 1_000_000n; // exact integer-paise floor of 50%

  const warnings: Array<{ code: string; message: string }> = [];
  let netAvailableForS18 = args.grossPaise - args.statutoryLevyDeductionsPaise - netFloor;
  if (netAvailableForS18 < 0n) {
    warnings.push({ code: 'STATUTORY_LEVIES_EXCEED_GROSS', message: 'Other-law statutory levies exceed gross above net floor; s.18(2) deductions reduced to zero.' });
    netAvailableForS18 = 0n;
  }
  let remainingPool = s18CapPaise < netAvailableForS18 ? s18CapPaise : netAvailableForS18;

  const sorted = [...args.requests].sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const items: AppliedDeductionV2[] = [];

  for (const r of sorted) {
    if (r.requestedPaise < 0n) throw new Error(`Negative deduction request for ${r.code}`);
    const reasons: string[] = [];
    let applied = 0n;
    let deferred = 0n;
    let expiredOrWrittenOffPaise = 0n;

    if (r.requestedPaise === 0n) {
      items.push({ code: r.code, category: r.category, requestedPaise: 0n, appliedPaise: 0n, deferredPaise: 0n, expiredOrWrittenOffPaise: 0n, reasons });
      continue;
    }

    // 1. Permanent statutory bars (never deferred)
    if (r.category === 'ADVANCE_PRE_EMPLOYMENT_TRAVEL') {
      expiredOrWrittenOffPaise = r.requestedPaise;
      reasons.push('S23A_PRE_EMPLOYMENT_TRAVEL_ADVANCE_NEVER_RECOVERABLE');
      warnings.push({ code: 'ADVANCE_TRAVEL_BANNED', message: `${r.code}: pre-employment travel advance cannot be deducted from wages (s.23(a))` });
      items.push({ code: r.code, category: r.category, requestedPaise: r.requestedPaise, appliedPaise: 0n, deferredPaise: 0n, expiredOrWrittenOffPaise, reasons });
      continue;
    }
    if (r.category === 'FINE') {
      if (!r.fineImpositionDate) throw new Error(`FINE item ${r.code} requires fineImpositionDate for s.19(6) 90-day check`);
      if (!isFineWithin90Days(r.fineImpositionDate, args.paymentDateIso)) {
        expiredOrWrittenOffPaise = r.requestedPaise;
        reasons.push('S19_6_90DAY_EXPIRED_NOT_RECOVERABLE');
        warnings.push({ code: 'FINE_90_DAY_EXPIRED', message: `${r.code}: fine imposed ${r.fineImpositionDate} cannot be recovered after 90 days on ${args.paymentDateIso} (s.19(6))` });
        items.push({ code: r.code, category: r.category, requestedPaise: r.requestedPaise, appliedPaise: 0n, deferredPaise: 0n, expiredOrWrittenOffPaise, reasons });
        continue;
      }
    }
    // 2. Procedural bars (defer until show-cause completed — still bounded by fine 90-day expiry at each run)
    const needsShowCause = r.category === 'FINE' || r.category === 'DAMAGE_LOSS' || r.category === 'ABSENCE';
    if (needsShowCause && r.showCauseNoticeGiven !== true) {
      const code = r.category === 'FINE' ? 'RULE_16_SHOW_CAUSE' : r.category === 'ABSENCE' ? 'RULE_17_ABSENCE_INTIMATION' : 'RULE_18_DAMAGE_SHOW_CAUSE';
      deferred = r.requestedPaise; // deferred within legal window; fine will expire at day 90 on subsequent runs
      reasons.push(code);
      warnings.push({ code: 'SHOW_CAUSE_PENDING', message: `${r.code}: deduction held pending ${code} (7-day show-cause procedure)` });
      items.push({ code: r.code, category: r.category, requestedPaise: r.requestedPaise, appliedPaise: 0n, deferredPaise: deferred, expiredOrWrittenOffPaise: 0n, reasons });
      continue;
    }
    if (r.category === 'ADVANCE_PRE_EMPLOYMENT_CASH' && r.completeWagePeriod === false) {
      deferred = r.requestedPaise;
      reasons.push('S23A_FIRST_COMPLETE_WAGE_PERIOD_ONLY');
      items.push({ code: r.code, category: r.category, requestedPaise: r.requestedPaise, appliedPaise: 0n, deferredPaise: deferred, expiredOrWrittenOffPaise: 0n, reasons });
      continue;
    }

    // 3. Category-specific statutory ceiling
    let lawfulCeiling = r.requestedPaise;
    if (r.category === 'FINE') {
      const fineCap = (args.wagesPaise * 30_000n) / 1_000_000n; // floor(3% of wages)
      if (lawfulCeiling > fineCap) {
        lawfulCeiling = fineCap;
        expiredOrWrittenOffPaise = r.requestedPaise - fineCap; // excess over 3% is not a lawful fine — never deduct or carry
        reasons.push('S19_4_3PCT_FINE_CAP');
      }
    }

    // 4. s.18(3) pool cap & net availability cap
    const headroom = remainingPool < netAvailableForS18 ? remainingPool : netAvailableForS18;
    const canPartial = r.allowPartial !== false;
    let give = lawfulCeiling < headroom ? lawfulCeiling : headroom;
    if (!canPartial && give < lawfulCeiling) give = 0n;
    if (give < 0n) give = 0n;

    deferred = lawfulCeiling - give; // unapplied lawful amount (Rule 13 carry-forward for non-fines; within 90 days for fines)
    if (deferred > 0n) {
      if (remainingPool < lawfulCeiling) reasons.push('S18_3_50PCT_CAP');
      if (netAvailableForS18 < lawfulCeiling) reasons.push('NET_PAY_FLOOR');
      warnings.push({ code: 'DEDUCTION_DEFERRED', message: `${r.code}: applying ${give} of ${lawfulCeiling} lawful paise now; deferring ${deferred} paise.` });
    }

    applied = give;
    remainingPool -= applied;
    netAvailableForS18 -= applied;

    items.push({
      code: r.code, category: r.category, requestedPaise: r.requestedPaise,
      appliedPaise: applied, deferredPaise: deferred, expiredOrWrittenOffPaise: expiredOrWrittenOffPaise, reasons,
    });
  }

  const appliedS18 = items.reduce((acc, i) => acc + i.appliedPaise, 0n);
  const appliedTotal = args.statutoryLevyDeductionsPaise + appliedS18;
  return {
    statutoryLevyDeductionsPaise: args.statutoryLevyDeductionsPaise,
    appliedS18Paise: appliedS18,
    s18CapPaise,
    appliedTotalPaise: appliedTotal,
    netPayPaise: args.grossPaise - appliedTotal,
    items,
    warnings,
  };
}
