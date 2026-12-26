/**
 * Operational payroll pure algorithms derived from documented vendor mechanics + statutory cross-checks:
 *  1. mapAttendanceWindowToPayrollCycle â€” Zoho Payroll's "attendance period ending within payroll cycle" rule.
 *  2. allocateNetPayWithholdAndRelease â€” net-pay withhold/release allocation with Zoho's current-hold release block
 *     and Code on Wages s.17 statutory wage due-date guard (never silently delays wages beyond statutory deadline).
 *  3. computeNetPaySplits â€” Check's documented mixed amount/percentage/remainder priority split rules (pure math, default OFF).
 *  4. planLoanInstalmentRecoveries â€” fixes hrlance's orphaned-instalment month-equality filter.
 */
import { formatIso } from './civil.js';
import { roundHalfUpDiv } from './rational.js';

function dimOfMonth(y: number, m: number): number {
  return m === 2 ? (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0) ? 29 : 28) : [4, 6, 9, 11].includes(m) ? 30 : 31;
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ 1. Attendance window mapping (Zoho rule) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

function attendanceWindowWithEnd(endDay: number, year: number, month: number): { from: string; to: string } {
  const toIso = formatIso(year, month, endDay);
  const toDim = dimOfMonth(year, month);
  if (endDay >= toDim) {
    // Month-end cycle (e.g. 1stâ€“last day of month)
    return { from: formatIso(year, month, 1), to: toIso };
  }
  // Previous month (mâˆ’1) of (year, month)
  const prevTot = year * 12 + (month - 1) - 1;
  const py = Math.floor(prevTot / 12), pm = (prevTot % 12) + 1;
  const prevDim = dimOfMonth(py, pm);
  // Attendance window runs from (endDay + 1) of previous month (clamped to prev month days; e.g. endDay 20 -> 21st) to endDay of current month.
  const startDay = Math.min(prevDim, endDay + 1);
  return { from: formatIso(py, pm, startDay), to: toIso };
}

export function mapAttendanceWindowToPayrollCycle(args: {
  payrollStartIso: string;
  payrollEndIso: string;
  /** Attendance period end day-of-month (1..28 for non-month-end cycles like 21stâ€“20th -> 20); 0 means calendar month-end. */
  attendanceEndDayOfMonth: number;
}): { status: 'MAPPED'; attendanceStartIso: string; attendanceEndIso: string } | { status: 'UNMAPPED_AMBIGUOUS_WINDOW'; candidateWindows: Array<{ from: string; to: string }> } {
  if (args.payrollEndIso < args.payrollStartIso) throw new Error('payrollEndIso before payrollStartIso');
  if (!Number.isInteger(args.attendanceEndDayOfMonth) || args.attendanceEndDayOfMonth < 0 || args.attendanceEndDayOfMonth > 28) {
    throw new Error('attendanceEndDayOfMonth must be 0 (month-end) or integer 1..28');
  }
  const startYear = Number(args.payrollStartIso.slice(0, 4)), startMonth = Number(args.payrollStartIso.slice(5, 7));

  const map = new Map<string, { from: string; to: string }>();
  for (let mOffset = -2; mOffset <= 14; mOffset++) {
    const tot = startYear * 12 + (startMonth - 1) + mOffset;
    const ry = Math.floor(tot / 12), rm = (tot % 12) + 1;
    const endDay = args.attendanceEndDayOfMonth === 0 ? dimOfMonth(ry, rm) : args.attendanceEndDayOfMonth;
    const w = attendanceWindowWithEnd(endDay, ry, rm);
    if (w.to >= args.payrollStartIso && w.to <= args.payrollEndIso && w.from <= w.to) {
      map.set(`${w.from}|${w.to}`, w);
    }
  }
  const uniq = [...map.values()].sort((a, b) => (a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  if (uniq.length === 1) return { status: 'MAPPED', attendanceStartIso: uniq[0]!.from, attendanceEndIso: uniq[0]!.to };
  return { status: 'UNMAPPED_AMBIGUOUS_WINDOW', candidateWindows: uniq };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ 2. Net-pay withhold & release â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface WithheldBalanceItemV2 {
  withholdingEventId: string;
  openingWithheldBalancePaise: bigint;
  originalWithheldFromPeriodIso: string;
  statutoryWageDueDateIso: string;
}

export function allocateNetPayWithholdAndRelease(args: {
  currentPeriodNetPayPaise: bigint;      // current month net pay AFTER statutory & s.18 deductions
  requestedNewWithholdPaise: bigint;     // portion of current net pay to hold from immediate payout
  withholdReason: 'NEW_JOINER_END_OF_MONTH' | 'NOTICE_PERIOD_EXIT' | 'STATUTORY_PERMITTED_OTHER' | 'DISCRETIONARY_UNVERIFIED';
  currentSalaryOnHold: boolean;
  currentPeriodStatutoryWageDueDateIso: string;
  plannedDisbursementDateIso: string;
  priorWithheldBalances: readonly WithheldBalanceItemV2[];
  requestedReleases: ReadonlyArray<{ withholdingEventId: string; releasePaise: bigint }>;
  legalExceptionApprovedForDelay?: boolean;
  legalExceptionReason?: string;
}): {
  withheldFromCurrentNetPaise: bigint;
  releasedFromPriorWithheldPaise: bigint;
  currentNetPayDisbursedImmediatelyPaise: bigint;
  priorLiabilityPaidOutSeparatelyPaise: bigint;
  totalBankDisbursementThisPeriodPaise: bigint;
  closingWithheldLiabilityPaise: bigint;
  perEvent: Array<{ withholdingEventId: string; releasedNowPaise: bigint; closingBalancePaise: bigint }>;
  warnings: string[];
} {
  if (args.currentPeriodNetPayPaise < 0n || args.requestedNewWithholdPaise < 0n) {
    throw new Error('Net pay and withhold request must be non-negative');
  }
  const warnings: string[] = [];
  let effectiveWithholdReq = args.requestedNewWithholdPaise;
  if (effectiveWithholdReq > 0n) {
    const plannedAfterStatutoryDue = args.plannedDisbursementDateIso > args.currentPeriodStatutoryWageDueDateIso;
    const discretionary = args.withholdReason === 'DISCRETIONARY_UNVERIFIED';
    if ((plannedAfterStatutoryDue || discretionary) && args.legalExceptionApprovedForDelay !== true) {
      warnings.push(plannedAfterStatutoryDue
        ? 'WITHHOLD_BLOCKED_AFTER_STATUTORY_WAGE_DUE_DATE_S17'
        : 'WITHHOLD_BLOCKED_UNVERIFIED_REASON');
      effectiveWithholdReq = 0n;
    } else if (args.legalExceptionApprovedForDelay === true && args.legalExceptionReason && args.legalExceptionReason.trim().length > 0) {
      warnings.push(`WITHHOLD_LEGAL_EXCEPTION_RECORDED: ${args.legalExceptionReason}`);
    }
  }
  const withheldNow = effectiveWithholdReq < args.currentPeriodNetPayPaise ? effectiveWithholdReq : args.currentPeriodNetPayPaise;
  const currentImmediate = args.currentPeriodNetPayPaise - withheldNow;

  const reqMap = new Map<string, bigint>();
  for (const r of args.requestedReleases) {
    if (r.releasePaise < 0n) throw new Error('releasePaise must be non-negative');
    reqMap.set(r.withholdingEventId, (reqMap.get(r.withholdingEventId) ?? 0n) + r.releasePaise);
  }
  const seenIds = new Set<string>();
  let releasedNow = 0n;
  const perEvent = args.priorWithheldBalances.map((b) => {
    if (b.openingWithheldBalancePaise < 0n) throw new Error('openingWithheldBalancePaise must be non-negative');
    if (seenIds.has(b.withholdingEventId)) throw new Error(`Duplicate withholdingEventId ${b.withholdingEventId}`);
    seenIds.add(b.withholdingEventId);
    const rawReq = reqMap.get(b.withholdingEventId) ?? 0n;
    let give = rawReq < b.openingWithheldBalancePaise ? rawReq : b.openingWithheldBalancePaise;
    if (args.currentSalaryOnHold && give > 0n) {
      give = 0n;
      warnings.push(`RELEASE_BLOCKED_CURRENT_SALARY_ON_HOLD: ${b.withholdingEventId}`);
    }
    releasedNow += give;
    return { withholdingEventId: b.withholdingEventId, releasedNowPaise: give, closingBalancePaise: b.openingWithheldBalancePaise - give };
  });

  const openingTotal = args.priorWithheldBalances.reduce((a, b) => a + b.openingWithheldBalancePaise, 0n);
  const closingTotal = openingTotal + withheldNow - releasedNow;
  const sumEventClosing = perEvent.reduce((a, e) => a + e.closingBalancePaise, 0n) + withheldNow;
  if (sumEventClosing !== closingTotal) throw new Error('Internal conservation invariant violated');

  return {
    withheldFromCurrentNetPaise: withheldNow,
    releasedFromPriorWithheldPaise: releasedNow,
    currentNetPayDisbursedImmediatelyPaise: currentImmediate,
    priorLiabilityPaidOutSeparatelyPaise: releasedNow,
    totalBankDisbursementThisPeriodPaise: currentImmediate + releasedNow,
    closingWithheldLiabilityPaise: closingTotal,
    perEvent,
    warnings,
  };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ 3. Net pay splits (Check documented mixed rules) â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface NetPaySplitRuleV2 {
  accountRef: string;
  priority: number; // lower = higher priority (1 highest)
  mode: 'AMOUNT' | 'PERCENT' | 'REMAINDER';
  amountPaise?: bigint;
  percentPpm?: bigint; // e.g. 600000 = 60%
}

export function computeNetPaySplits(args: { netPayPaise: bigint; splits: readonly NetPaySplitRuleV2[] }): {
  allocations: Array<{ accountRef: string; priority: number; allocatedPaise: bigint; basisPaise: bigint | null }>;
  unallocatedRemainderPaise: bigint;
} {
  if (args.netPayPaise < 0n) throw new Error('netPayPaise must be >= 0');
  const sorted = args.splits.map((s, idx) => ({ ...s, _idx: idx })).sort((a, b) => (a.priority !== b.priority ? a.priority - b.priority : a._idx - b._idx));
  const remainderRules = sorted.filter((s) => s.mode === 'REMAINDER');
  if (remainderRules.length > 1) throw new Error('NET_PAY_SPLIT_MULTIPLE_REMAINDERS: at most one REMAINDER rule allowed');

  // Pass 1: compute fixed AMOUNT allocations in priority order so we know exact allocated fixed amounts per priority level.
  const fixedByPriority = new Map<number, bigint>();
  let remainingForFixed = args.netPayPaise;
  for (const s of sorted) {
    if (s.mode === 'AMOUNT') {
      const req = s.amountPaise !== undefined && s.amountPaise > 0n ? s.amountPaise : 0n;
      const give = req < remainingForFixed ? req : remainingForFixed;
      fixedByPriority.set(s.priority, (fixedByPriority.get(s.priority) ?? 0n) + give);
      remainingForFixed -= give;
    }
  }

  // Pass 2: allocate in priority order; PERCENT base = netPay minus ALLOCATED amount-based splits at STRICTLY higher priority (never negative, percentages don't reduce each other).
  const higherFixedAllocated = new Map<number, bigint>();
  let cumFixed = 0n;
  const priSorted = [...new Set(sorted.map((s) => s.priority))].sort((a, b) => a - b);
  for (const p of priSorted) {
    higherFixedAllocated.set(p, cumFixed);
    cumFixed += fixedByPriority.get(p) ?? 0n;
  }

  let remaining = args.netPayPaise;
  const out: Array<{ accountRef: string; priority: number; allocatedPaise: bigint; basisPaise: bigint | null }> = [];
  for (const s of sorted) {
    let alloc = 0n;
    let basis: bigint | null = null;
    if (s.mode === 'AMOUNT') {
      const req = s.amountPaise !== undefined && s.amountPaise > 0n ? s.amountPaise : 0n;
      alloc = req < remaining ? req : remaining;
    } else if (s.mode === 'PERCENT') {
      const ppm = s.percentPpm !== undefined && s.percentPpm > 0n ? s.percentPpm : 0n;
      const pctBase = args.netPayPaise - (higherFixedAllocated.get(s.priority) ?? 0n); // >= 0 always since higher fixed allocated <= netPay
      const raw = roundHalfUpDiv(pctBase * ppm, 1_000_000n);
      basis = pctBase;
      alloc = raw < remaining ? raw : remaining;
    } else {
      alloc = remaining;
    }
    if (alloc < 0n) alloc = 0n;
    if (alloc > remaining) alloc = remaining;
    remaining -= alloc;
    out.push({ accountRef: s.accountRef, priority: s.priority, allocatedPaise: alloc, basisPaise: basis });
  }
  return { allocations: out, unallocatedRemainderPaise: remaining };
}

// â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€ 4. Loan instalment overdue/current selection & partial-recovery accounting â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export interface LoanInstalmentStateV2 {
  id: string;
  loanId: string;
  instalmentNo: number;
  dueDateIso: string;
  scheduledTotalPaise: bigint;
  alreadyRecoveredPaise: bigint;
  deductedFlag: boolean;
}

export interface LoanRecoveryAllocationV2 {
  instalmentId: string;
  requestedThisRunPaise: bigint;
  appliedThisRunPaise: bigint;
  pendingAfterThisRunPaise: bigint;
  markDeductedTrueThisRun: boolean;
}

export function planLoanInstalmentRecoveries(args: {
  instalments: readonly LoanInstalmentStateV2[];
  periodEndIso: string;
  appliedByInstalmentId?: ReadonlyMap<string, bigint>;
}): { requests: Array<{ id: string; remainingDuePaise: bigint; priorityOrder: number; dueDateIso: string }>; summaryWithGivenApplied: LoanRecoveryAllocationV2[] } {
  const eligible = args.instalments
    .filter((r) => !r.deductedFlag && r.alreadyRecoveredPaise < r.scheduledTotalPaise && r.dueDateIso <= args.periodEndIso)
    .sort((a, b) => (a.dueDateIso !== b.dueDateIso ? (a.dueDateIso < b.dueDateIso ? -1 : 1) : a.instalmentNo !== b.instalmentNo ? a.instalmentNo - b.instalmentNo : a.id < b.id ? -1 : 1));

  const requests = eligible.map((r, idx) => ({
    id: r.id, remainingDuePaise: r.scheduledTotalPaise - r.alreadyRecoveredPaise, priorityOrder: idx, dueDateIso: r.dueDateIso,
  }));

  const summary: LoanRecoveryAllocationV2[] = eligible.map((r) => {
    const rem = r.scheduledTotalPaise - r.alreadyRecoveredPaise;
    const rawApplied = args.appliedByInstalmentId?.get(r.id) ?? 0n;
    const applied = rawApplied < 0n ? 0n : rawApplied > rem ? rem : rawApplied;
    const newTotalRecovered = r.alreadyRecoveredPaise + applied;
    const pending = r.scheduledTotalPaise - newTotalRecovered;
    return {
      instalmentId: r.id, requestedThisRunPaise: rem, appliedThisRunPaise: applied,
      pendingAfterThisRunPaise: pending, markDeductedTrueThisRun: pending === 0n,
    };
  });
  return { requests, summaryWithGivenApplied: summary };
}
