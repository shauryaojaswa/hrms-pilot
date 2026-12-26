/**
 * The payroll engine entry point.
 *
 * computeEmployeePayroll() is a PURE function: no database, no clock, no
 * network, no randomness. Given the same snapshot, policy, rule-packs and
 * engine version it produces byte-identical output — which is what makes the
 * golden dataset, parallel runs and crash-resume provable rather than hopeful.
 *
 * Order of operations (deliberate, because several steps feed each other):
 *   1. period math            days → proration factor
 *   2. structure evaluation   monthly amounts, topological order
 *   3. proration              LOP / service factor, rounding reconciliation
 *   4. overtime               rate from wages EXCLUDING overtime (see note)
 *   5. statutory wages        s.2(88) base incl. overtime in the 50% test
 *   6. PF / ESI               per rule-pack SEGMENT (mid-period law changes)
 *   7. PT / LWF               state packs, charge months
 *   8. TDS                    annual projection, regime-aware
 *   9. other deductions, provisions, totals, exceptions, hashes
 */
import {
  Decimal,
  RoundingMode,
  fromDecimal,
  paise,
  toDecimal,
  type Paise,
} from '@hrms/money';
import { orderComponents } from './dag.js';
import { evaluateFormula } from './formula.js';
import { hashObject, hashObjectV2 } from './hash.js';
import { computeSettlementDues } from './settlement-dues.js';
import { computeLtaBridge, computePerquisitesBridge } from './perquisites-bridge.js';
import {
  computePeriodMath,
  computeSegmentPayableDays,
  daysBetween,
  lopWeight,
  monthOf,
  serviceDaysInRange,
} from './period.js';
import { applyWageDeductionsWaterfall, type S18Category } from './v2/deduction-waterfall.js';
import {
  resolveRulePack,
  resolveRulePackSegments,
  type BonusPayload,
  type EsiPayload,
  type GratuityPayload,
  type LwfPayload,
  type PfPayload,
  type PtPayload,
  type RulePack,
  type TdsPayload,
  type WagesPayload,
} from './rulepacks.js';
import {
  computeBonusProvision,
  computeEsi,
  computeGratuityProvision,
  computeLwf,
  computePf,
  computePt,
  type EsiSegmentInput,
  type PfSegmentInput,
} from './statutory.js';
import { computeHraExemption, computeMonthlyTds } from './tds.js';
import { computeStatutoryWages, type WageItem } from './wages.js';
import type {
  EmployeeSnapshot,
  ExemptionKind,
  PayrollException,
  PayrollLine,
  PayrollPolicy,
  PayrollResult,
  PeriodContext,
  RoundingPolicy,
  WageCharacter,
} from './types.js';

export const ENGINE_VERSION = '0.3.0';

export class PayrollError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PayrollError';
  }
}

export interface ComputeInput {
  snapshot: EmployeeSnapshot;
  period: PeriodContext;
  policy: PayrollPolicy;
  rulePacks: readonly RulePack[];
  engineVersion?: string;
  /** Canonical hash version for new runs: 1 = legacy V1, 2 = injective V2 (default 2). */
  hashVersion?: 1 | 2;
  /** Run kind �?" drives full-and-final settlement terminal dues. */
  runKind?: string;
  settlement?: boolean;
}

const ZERO = paise(0);

/**
 * A manual PT/LWF override amount, only when it is a plain non-negative
 * integer paise string. Anything else (absent, number, negative, float) is
 * treated as no override, so old snapshots and old rows never change.
 */
function manualOverrideAmount(value: string | undefined): Paise | null {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null;
  return BigInt(value) as Paise;
}

/**
 * Resolve a state pack, tolerating its absence only when a manual override
 * supplies the amount instead: a state the packs do not encode must still be
 * payable when the operator entered PT/LWF by hand (O9).
 */
function resolveOptionalPack<P>(
  packs: readonly RulePack[],
  code: 'PT' | 'LWF',
  asOf: string,
  state: string,
  localBody: string | null | undefined,
  optional: boolean,
): RulePack<P> | null {
  try {
    return resolveRulePack<P>(packs, code, asOf, state, localBody);
  } catch (error) {
    if (optional) return null;
    throw error;
  }
}


function isSettlementRun(input: ComputeInput): boolean {
  const kind = (input.runKind ?? input.snapshot.runKind ?? '').toString();
  if (kind && /settle|final|fnf/i.test(kind)) return true;
  if (input.settlement || input.snapshot.settlement || input.snapshot.finalSettlement || input.snapshot.isFinalSettlement) return true;
  return false;
}

function isBonusRun(input: ComputeInput): boolean {
  const kind = (input.runKind ?? input.snapshot.runKind ?? '').toString();
  return /bonus/i.test(kind);
}

function applyRounding(value: Decimal, policy: RoundingPolicy): Paise {
  switch (policy) {
    case 'PAISE_HALF_UP':
      return fromDecimal(value, RoundingMode.HALF_UP);
    case 'PAISE_HALF_EVEN':
      return fromDecimal(value, RoundingMode.HALF_EVEN);
    case 'RUPEE_HALF_UP':
      return (fromDecimal(value.div(100), RoundingMode.HALF_UP) * 100n) as Paise;
    case 'RUPEE_CEIL':
      return (fromDecimal(value.div(100), RoundingMode.CEIL) * 100n) as Paise;
    case 'RUPEE_FLOOR':
      return (fromDecimal(value.div(100), RoundingMode.FLOOR) * 100n) as Paise;
  }
}

/**
 * The short-period credit factor, `min(1, daysInPeriod / divisor)`.
 *
 * WHY: under FIXED_DIVISOR a period with no LOP pays a full month whatever its
 * length - correct for a real month, wrong for a 19-day transition period or a
 * first period that starts mid-month. With `policy.periodCredit` the prorated
 * earnings carry this ADDITIONAL factor on top of the LOP factor, so a short
 * period pays a short month (`19/30`, not `1`).
 *
 * The divisor is `policy.lopDivisor` - the company's payroll divisor - in both
 * LOP models, because the question is "how much of a month is this period",
 * not "how many days does it have". A full 30-day month is 1; a 31-day month
 * is capped at 1. For CALENDAR_DAYS this deliberately goes beyond the model's
 * own payable/daysInPeriod (which is 1 for a short fully-paid period).
 *
 * Off by default: absent or false returns exactly 1 and nothing downstream
 * changes - every existing golden vector stays byte-identical.
 */
function periodCreditFactor(daysInPeriod: number, policy: PayrollPolicy): Decimal {
  if (policy.periodCredit !== true) return new Decimal(1);
  const divisor = policy.lopDivisor > 0 ? policy.lopDivisor : daysInPeriod;
  if (divisor <= 0) return new Decimal(1);
  const factor = new Decimal(daysInPeriod).div(divisor);
  return factor.gt(1) ? new Decimal(1) : factor;
}

/**
 * The statutory period a PT slab is actually tested against.
 *  HALF_YEARLY → Apr–Sep or Oct–Mar (the Indian financial half-years).
 *  ANNUAL      → the financial year, Apr–Mar.
 * Used to detect employees whose actual income for the basis period cannot be
 * projected from a single month's wages.
 */
function basisPeriodFor(
  slabBasis: 'MONTHLY' | 'HALF_YEARLY' | 'ANNUAL',
  periodEnd: string,
): { from: string; to: string } | null {
  const year = Number(periodEnd.slice(0, 4));
  const month = monthOf(periodEnd);
  if (slabBasis === 'HALF_YEARLY') {
    return month >= 4 && month <= 9
      ? { from: `${year}-04-01`, to: `${year}-09-30` }
      : { from: `${year}-10-01`, to: `${year + 1}-03-31` };
  }
  if (slabBasis === 'ANNUAL') {
    return month >= 4
      ? { from: `${year}-04-01`, to: `${year + 1}-03-31` }
      : { from: `${year - 1}-04-01`, to: `${year}-03-31` };
  }
  return null;
}

type SalarySliceLike = { from: string; to: string; structure: any; monthly: any; label?: string };

function computeEmployeePayrollSliced(input: ComputeInput, slices: SalarySliceLike[]): PayrollResult {
  const { period, policy } = input;
  const snapshot = input.snapshot;
  const math = computePeriodMath(period, snapshot, policy);

  // Per-slice payable days and factor. The short-period credit (opt-in) is
  // one factor for the whole period, applied to every slice's factor.
  const credit = periodCreditFactor(math.daysInPeriod, policy);
  const sliceMeta = slices.map((sl) => {
    const seg = computeSegmentPayableDays({
      days: snapshot.days,
      from: sl.from,
      to: sl.to,
      joinDate: snapshot.joinDate,
      exitDate: snapshot.exitDate,
      totalPayableDays: math.payableDays,
      daysInPeriod: math.daysInPeriod,
      serviceDays: math.serviceDays,
    });
    const cal = daysBetween(sl.from, sl.to);
    const serviceDays = serviceDaysInRange({
      from: sl.from,
      to: sl.to,
      joinDate: snapshot.joinDate,
      exitDate: snapshot.exitDate,
    });
    const rawLop = new Decimal(serviceDays).minus(seg.payableDays);
    const lop = rawLop.lt(0) ? new Decimal(0) : rawLop;
    const calShare = new Decimal(cal).div(math.daysInPeriod);
    const serviceShare = new Decimal(serviceDays).div(math.daysInPeriod);
    // FIXED_DIVISOR inside a slice: the slice earns its calendar share of
    // service days (never the whole month for a part-month slice) and loses
    // 1/divisor per LOP day; non-service days in the slice earn nothing but
    // are not LOP either (F-26).
    const rawSliceFactor = policy.lopModel === 'CALENDAR_DAYS'
      ? seg.payableDays.div(math.daysInPeriod)
      : serviceShare.minus(lop.div(policy.lopDivisor));
    const sliceFactor = policy.lopModel === 'CALENDAR_DAYS'
      ? rawSliceFactor
      : rawSliceFactor.gt(serviceShare)
        ? serviceShare
        : rawSliceFactor;
    const clamped = sliceFactor.lt(0) ? new Decimal(0) : sliceFactor.gt(1) ? new Decimal(1) : sliceFactor;
    const credited = clamped.mul(credit);
    const finalFactor = credited.gt(1) ? new Decimal(1) : credited;
    const nonProrateFactor = calShare;
    return { sl, seg, cal, lop, sliceFactor: finalFactor, nonProrateFactor, exact: seg.exact };
  });

  // Evaluate each slice's structure and accumulate blended monthly amounts per component.
  const totals = new Map<string, Paise>();
  const sliceAmounts: Map<string, Paise>[] = slices.map(() => new Map<string, Paise>());
  let totalLopImpact = new Decimal(0);

  for (let i = 0; i < slices.length; i++) {
    const sl = slices[i]!;
    const meta = sliceMeta[i]!;
    const ordered = orderComponents(sl.structure.components);
    const scope: Record<string, Decimal> = {
      DAYS_IN_PERIOD: new Decimal(math.daysInPeriod),
      SERVICE_DAYS: new Decimal(math.serviceDays),
      LOP_DAYS: math.lopDays,
      PAYABLE_DAYS: math.payableDays,
      OT_HOURS: math.otHours,
      PRORATION_FACTOR: math.factor,
    };
    for (const { def } of ordered) {
      if (def.source === 'FIXED') {
        const amount = sl.monthly[def.code];
        if (amount === undefined) {
          throw new PayrollError(`Missing monthly amount for fixed component "${def.code}"`);
        }
        scope[def.code] = toDecimal(amount);
      } else {
        scope[def.code] = evaluateFormula(def.formula!, scope);
      }
    }

    for (const { def } of ordered) {
      if (def.kind !== 'EARNING') continue;
      const monthly = scope[def.code]!;
      const factor = def.prorate ? meta.sliceFactor : meta.nonProrateFactor;
      const amount = applyRounding(monthly.mul(factor), def.rounding);
      const prev = totals.get(def.code) ?? ZERO;
      totals.set(def.code, (prev + amount) as Paise);
      sliceAmounts[i]!.set(def.code, amount);
      if (def.prorate) {
        totalLopImpact = totalLopImpact.plus(monthly.minus(toDecimal(amount)));
      }
    }
  }

  // Build a blended snapshot whose components are FIXED (amounts already prorated).
  const blendedStructure = cloneStructureWithFixed(slices);
  const blendedMonthly: Record<string, Paise> = {};
  for (const [code, amt] of totals) blendedMonthly[code] = amt;

  const blendedSnapshot: EmployeeSnapshot = {
    ...snapshot,
    structure: blendedStructure,
    monthly: blendedMonthly,
    salarySlices: undefined,
    salaryVersions: undefined,
    slices: undefined,
    versions: undefined,
    revisions: undefined,
  };

  const result = computeEmployeePayroll({
    snapshot: blendedSnapshot,
    period,
    policy,
    rulePacks: input.rulePacks,
    engineVersion: input.engineVersion,
    ...(input.hashVersion !== undefined ? { hashVersion: input.hashVersion } : {}),
    // Preserve settlement/bonus run kind across the sliced recursion: without
    // this a final-settlement run with a mid-period revision silently dropped
    // terminal dues and bonus runs paid monthly provisions (F-26).
    ...(input.runKind !== undefined ? { runKind: input.runKind } : {}),
    ...(input.settlement !== undefined ? { settlement: input.settlement } : {}),
  });

  // Annotate trace with per-slice breakdown.
  for (const line of result.lines) {
    if (!totals.has(line.code)) continue;
    const slicesTrace = slices.map((sl, i) => ({
      from: sl!.from,
      to: sl!.to,
      amountPaise: (sliceAmounts[i]!.get(line.code) ?? ZERO).toString(),
      factor: sliceMeta[i]!.sliceFactor.toString(),
    }));
    line.trace = {
      ...line.trace,
      slices: slicesTrace,
      notes: [
        ...(line.trace?.notes ?? []),
        ...slicesTrace.map((s) => `${s.from}..${s.to}: ${s.amountPaise} paise`),
        ...(credit.lt(1)
          ? [`Short-period credit applied to every slice factor: ${credit.toString()}.`]
          : []),
      ],
      children: slicesTrace.map((s) => ({
        rule: 'EARNING.slice',
        inputs: { from: s.from, to: s.to, amountPaise: s.amountPaise, factor: s.factor },
      })),
    };
  }

  result.lopImpactPaise = fromDecimal(totalLopImpact, RoundingMode.HALF_UP);
  return result;
}

// �"?�"? Salary slice resolution �"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?�"?
function resolveSalarySlices(snapshot: EmployeeSnapshot, period: PeriodContext): SalarySliceLike[] | null {
  const candidates = [
    (snapshot as any).salarySlices,
    (snapshot as any).salaryVersions,
    (snapshot as any).slices,
    (snapshot as any).versions,
    (snapshot as any).revisions,
  ];
  let raw: any = null;
  for (const c of candidates) {
    if (Array.isArray(c) && c.length > 0) {
      raw = c;
      break;
    }
  }
  if (!raw) return null;

  type Out = { from: string; to: string; structure: any; monthly: any; label?: string };
  const out: Out[] = [];
  for (const entry of raw) {
    const src = entry?.version ?? entry;
    const structure = src?.structure ?? entry?.structure;
    const monthly = src?.monthly ?? entry?.monthly;
    if (!structure || !monthly) continue;
    const fromRaw = entry?.from ?? entry?.validFrom ?? entry?.effectiveFrom ?? src?.validFrom ?? src?.effectiveFrom ?? period.periodStart;
    const toRaw = entry?.to ?? entry?.validTo ?? entry?.effectiveTo ?? src?.validTo ?? src?.effectiveTo;
    const from = fromRaw > period.periodStart ? fromRaw : period.periodStart;
    const to = (toRaw === null || toRaw === undefined)
      ? period.periodEnd
      : (toRaw < period.periodEnd ? toRaw : period.periodEnd);
    if (from > to) continue;
    out.push({ from, to, structure, monthly, label: entry?.label ?? src?.label });
  }
  if (out.length === 0) return null;

  // Salary slices must be a gap-free, overlap-free partition of the pay
  // period. Previously overlapping slices were summed, paying the same day
  // twice (F-26) and gaps were silently underpaid.
  out.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  for (let i = 0; i < out.length; i++) {
    const cur = out[i]!;
    if (i === 0 && cur.from !== period.periodStart) {
      throw new PayrollError(
        `Salary slices do not cover the pay period: first slice starts ${cur.from}, period starts ${period.periodStart}.`,
      );
    }
    if (i > 0) {
      const prev = out[i - 1]!;
      if (cur.from <= prev.to) {
        throw new PayrollError(
          `Salary slices overlap: ${prev.from}..${prev.to} overlaps ${cur.from}..${cur.to}. Fix the salary version effective dates.`,
        );
      }
      // daysBetween is INCLUSIVE: adjacent dates (prev.to + 1 day) count 2.
      if (daysBetween(prev.to, cur.from) !== 2) {
        throw new PayrollError(
          `Salary slices leave a gap between ${prev.to} and ${cur.from}. Fix the salary version effective dates.`,
        );
      }
    }
    if (i === out.length - 1 && cur.to !== period.periodEnd) {
      throw new PayrollError(
        `Salary slices do not cover the pay period: last slice ends ${cur.to}, period ends ${period.periodEnd}.`,
      );
    }
  }
  return out;
}

function cloneStructureWithFixed(slices: SalarySliceLike[]): any {
  const codes = new Set<string>();
  for (const sl of slices) for (const c of sl.structure.components) codes.add(c.code);
  const byCode = new Map<string, any>();
  for (const sl of slices) for (const c of sl.structure.components) if (!byCode.has(c.code)) byCode.set(c.code, c);
  const components = [...codes].map((code) => {
    const def = byCode.get(code);
    return { ...def, source: 'FIXED', prorate: false };
  });
  return { code: 'BLENDED', name: 'Blended salary slices', components };
}

const TDS_WARNING_MESSAGES: Record<string, string> = {
  PAN_MISSING_TDS_RAISED_TO_20PCT_FLOOR_S397_2_B_I:
    'No valid PAN on record: TDS raised to the s.397(2)(b)(i) 20% floor on estimated salary income.',
  PAN_MISSING_FOR_TDS: 'Employee PAN missing for salary TDS — 20% withholding applies under s.397(2)(b)(i).',
  HP_LOSS_SET_OFF_BLOCKED_NEW_REGIME_S202_2_B_II:
    'Declared house-property loss is not set off against salary under the new regime (s.202(2)(b)(ii)).',
  FORM_39_NOT_FILED_OR_VERIFIED:
    's.157 arrears relief not applied in TDS: Form 39 not filed/verified on portal (Rule 73(4)).',
  FORM_10E_NOT_FILED_OR_VERIFIED:
    'Arrears relief not applied in TDS: Form 10E not filed/verified (s.89, 1961 Act).',
  PAN_REQUIRED_FOR_ARREARS_RELIEF: 'Arrears relief requires a valid PAN on record.',
  FORM_PAN_MISMATCH_WITH_EMPLOYEE_PAN: 'PAN on arrears-relief form does not match employee PAN.',
};

export function computeEmployeePayroll(input: ComputeInput): PayrollResult {
  const engineVersion = input.engineVersion ?? ENGINE_VERSION;
  // New runs default to V2 collision-free hashing (F-09); old runs keep V1.
  const hashVersion: 1 | 2 = input.hashVersion ?? 2;
  const hashFn = (value: unknown): string => (hashVersion === 2 ? hashObjectV2(value) : hashObject(value));
  const resolvedSlices = resolveSalarySlices(input.snapshot, input.period);
  if (resolvedSlices && resolvedSlices.length > 1) {
    return computeEmployeePayrollSliced(input, resolvedSlices);
  }
  let snapshot = input.snapshot;
  if (resolvedSlices && resolvedSlices.length === 1) {
    snapshot = { ...snapshot, structure: resolvedSlices[0]!.structure, monthly: resolvedSlices[0]!.monthly };
  }
  const period = input.period;
  const policy = input.policy;
  const lines: PayrollLine[] = [];
  const exceptions: PayrollException[] = [];
  const versions: Record<string, string> = {};

  // ── 1. Period arithmetic ────────────────────────────────────────────────
  const math = computePeriodMath(period, snapshot, policy);
  // The LOP factor, plus the opt-in short-period credit. `credit` is exactly
  // 1 unless policy.periodCredit is true, so the default path is untouched.
  const credit = periodCreditFactor(math.daysInPeriod, policy);
  const prorationFactor = credit.eq(1) ? math.factor : math.factor.mul(credit);
  if (!math.attendanceMatches) {
    exceptions.push({
      code: 'ATTENDANCE_DAY_MISMATCH',
      severity: 'BLOCKER',
      message:
        `Attendance sheet accounts for ${math.attendanceDayCount.toString()} days, but the employee ` +
        `was in service for ${math.serviceDays} day(s) in this period. The sheet and the payroll ` +
        `period disagree — fix the sheet before running payroll.`,
    });
  }

  // Roster agreement: a WEEKLY_OFF on the sheet must be the employee's rostered
  // day off. A disagreement is reported as a WARNING, never resolved silently.
  const rosteredOff = new Set(snapshot.rosteredOffDates ?? []);
  if (snapshot.rosteredOffDates) {
    const disagreeing: string[] = [];
    for (const day of snapshot.days ?? []) {
      const isRosteredOff = rosteredOff.has(day.date);
      if (day.status === 'WEEKLY_OFF' && !isRosteredOff) {
        disagreeing.push(day.date);
      }
      if (isRosteredOff && day.status !== 'WEEKLY_OFF') {
        disagreeing.push(day.date);
      }
    }
    if (disagreeing.length > 0) {
      exceptions.push({
        code: 'ROSTER_WEEKLY_OFF_MISMATCH',
        severity: 'WARNING',
        message:
          `Attendance sheet and shift roster disagree on weekly off for: ${disagreeing.join(', ')}. ` +
          `Reported, not corrected silently.`,
      });
    }
  }

  // ── 2. Rule-packs ───────────────────────────────────────────────────────
  const asOf = period.periodEnd;
  const wagesPack = resolveRulePack<WagesPayload>(input.rulePacks, 'WAGES', asOf);
  const tdsPack = resolveRulePack<TdsPayload>(input.rulePacks, 'TDS', asOf);
  // A manual PT/LWF override (client convention, O9) supplies the amount
  // itself, so it must not depend on the state pack being encoded at all.
  const ptOverridePaise = manualOverrideAmount(snapshot.pt.manualOverridePaise);
  const lwfOverridePaise = manualOverrideAmount(snapshot.lwf.manualOverridePaise);
  const ptPack = resolveOptionalPack<PtPayload>(
    input.rulePacks,
    'PT',
    asOf,
    snapshot.state,
    snapshot.localBody,
    ptOverridePaise !== null,
  );
  const lwfPack = resolveOptionalPack<LwfPayload>(
    input.rulePacks,
    'LWF',
    asOf,
    snapshot.state,
    null,
    lwfOverridePaise !== null,
  );
  const gratuityPack = resolveRulePack<GratuityPayload>(input.rulePacks, 'GRATUITY', asOf);
  const bonusPack = resolveRulePack<BonusPayload>(input.rulePacks, 'BONUS', asOf);

  // PF and ESI can change MID-PERIOD (the 17 Sep 2026 ceiling change), so they
  // resolve to a list of segments rather than a single pack.
  const pfSegments = resolveRulePackSegments<PfPayload>(
    input.rulePacks,
    'PF',
    period.periodStart,
    period.periodEnd,
  );
  const esiSegments = resolveRulePackSegments<EsiPayload>(
    input.rulePacks,
    'ESI',
    period.periodStart,
    period.periodEnd,
  );

  // The input hash pins the ACTUAL law applied — not the tenant's whole pack
  // library. Two tenants running identical data under identical packs now share
  // an inputHash, and a pack change that does not affect this employee leaves
  // the hash untouched.
  const inputHash = hashFn({
    snapshot,
    period,
    policy,
    engineVersion,
    appliedPacks: {
      WAGES: wagesPack,
      TDS: tdsPack,
      // A fully overridden PT pack is not applied at all; the snapshot (and
      // its override) is what pins the decision.
      PT: ptOverridePaise !== null ? null : ptPack,
      LWF: lwfPack,
      GRATUITY: gratuityPack,
      BONUS: bonusPack,
      PF: pfSegments.map((segment) => segment.pack),
      ESI: esiSegments.map((segment) => segment.pack),
    },
  });

  versions.WAGES = wagesPack.version;
  versions.TDS = tdsPack.version;
  versions.PT =
    ptOverridePaise !== null
      ? `MANUAL_OVERRIDE@${snapshot.state}`
      : `${ptPack!.version}@${snapshot.state}${snapshot.localBody ? `/${snapshot.localBody}` : ''}`;
  versions.LWF =
    lwfOverridePaise !== null
      ? `MANUAL_OVERRIDE@${snapshot.state}`
      : `${lwfPack!.version}@${snapshot.state}`;
  versions.GRATUITY = gratuityPack.version;
  versions.BONUS = bonusPack.version;

  // ── 3. Evaluate the salary structure at FULL monthly values ─────────────
  const ordered = orderComponents(snapshot.structure.components);
  const scope: Record<string, Decimal> = {
    DAYS_IN_PERIOD: new Decimal(math.daysInPeriod),
    SERVICE_DAYS: new Decimal(math.serviceDays),
    LOP_DAYS: math.lopDays,
    PAYABLE_DAYS: math.payableDays,
    OT_HOURS: math.otHours,
    PRORATION_FACTOR: math.factor,
  };
  for (const { def } of ordered) {
    if (def.source === 'FIXED') {
      const amount = snapshot.monthly[def.code];
      if (amount === undefined) {
        throw new PayrollError(`Missing monthly amount for fixed component "${def.code}"`);
      }
      scope[def.code] = toDecimal(amount);
    } else {
      scope[def.code] = evaluateFormula(def.formula!, scope);
    }
  }

  // ── 4. Proration ────────────────────────────────────────────────────────
  const earnings = ordered.filter(({ def }) => def.kind === 'EARNING');
  const proratable = earnings.filter(({ def }) => def.prorate);

  const monthlyProratableTotal = proratable.reduce(
    (total, { def }) => total.plus(scope[def.code]!),
    new Decimal(0),
  );
  const expectedProrated = fromDecimal(monthlyProratableTotal.mul(prorationFactor), RoundingMode.HALF_UP);

  const amounts = new Map<string, Paise>();
  const notes = new Map<string, string[]>();
  let actualProrated = ZERO;
  let lopImpact = new Decimal(0);

  for (const { def } of earnings) {
    const monthly = scope[def.code]!;
    const amount = def.prorate
      ? applyRounding(monthly.mul(prorationFactor), def.rounding)
      : applyRounding(monthly, def.rounding);
    amounts.set(def.code, amount);
    if (def.prorate) {
      actualProrated = (actualProrated + amount) as Paise;
      lopImpact = lopImpact.plus(monthly.minus(toDecimal(amount)));
    }
  }

  // Rounding reconciliation: component sums must tie out to the proration
  // target EXACTLY. The residual lands on a declared balancing component, or
  // on a visible ROUNDING_ADJUSTMENT line — never silently absorbed.
  const residual = (expectedProrated - actualProrated) as Paise;
  const componentSumMode = policy.roundingReconciliation === 'COMPONENT_SUM';
  if (residual !== ZERO && !componentSumMode) {
    const balancing = earnings.find(
      ({ def }) => def.balancing && def.prorate && (amounts.get(def.code)! + residual) >= ZERO,
    );
    if (balancing) {
      const current = amounts.get(balancing.def.code)!;
      amounts.set(balancing.def.code, (current + residual) as Paise);
      notes.set(balancing.def.code, [
        `Rounding residual of ${residual.toString()} paise applied to keep earnings reconciled.`,
      ]);
    } else {
      lines.push({
        code: 'ROUNDING_ADJUSTMENT',
        name: 'Rounding Adjustment',
        kind: 'EARNING',
        amountPaise: residual,
        trace: {
          rule: 'PRORATION.reconcile',
          formula: 'expectedProrated − Σ rounded components',
          inputs: {
            expectedProratedPaise: expectedProrated.toString(),
            actualProratedPaise: actualProrated.toString(),
            residualPaise: residual.toString(),
          },
          notes: ['Included in gross and taxable salary; excluded from the statutory wage base.'],
        },
      });
    }
  }

  for (const { def } of earnings) {
    const amount = amounts.get(def.code)!;
    const monthly = scope[def.code]!;
    lines.push({
      code: def.code,
      name: def.name,
      kind: 'EARNING',
      amountPaise: amount,
      trace: {
        rule: def.source === 'FORMULA' ? 'EARNING.formula' : 'EARNING.fixed',
        formula: def.source === 'FORMULA' ? def.formula : undefined,
        rounding: def.rounding,
        inputs: {
          monthlyPaise: fromDecimal(monthly).toString(),
          prorated: def.prorate,
          factor: prorationFactor.toString(),
          payableDays: math.payableDays.toString(),
          character: def.character,
          ...(componentSumMode ? { roundingReconciliation: 'COMPONENT_SUM' } : {}),
          // Only present when the opt-in short-period credit changed the
          // factor of a PRORATED line - the default trace is byte-identical.
          ...(credit.lt(1) && def.prorate
            ? {
                periodCredit: true,
                periodCreditFactor: credit.toString(),
                daysInPeriod: math.daysInPeriod,
                periodCreditDivisor: policy.lopDivisor,
              }
            : {}),
        },
        notes: [
          ...(componentSumMode && residual !== ZERO && def.prorate
            ? [...(notes.get(def.code) ?? []), 'Rounding mode COMPONENT_SUM (client convention): each component keeps its rounded amount; no residual is forced.']
            : notes.get(def.code) ?? []),
          ...(credit.lt(1) && def.prorate
            ? [`Short-period credit: min(1, ${math.daysInPeriod}/${policy.lopDivisor}) = ${credit.toString()} applied to prorated earnings.`]
            : []),
        ],
      },
    });
  }

  // ── 5. Overtime ─────────────────────────────────────────────────────────
  // The OT rate is computed on "wages" (s.2(88)), which itself depends on
  // overtime (OT is in the 50% denominator). We resolve this with a DEFINED
  // order rather than iteration: rate first from wages excluding OT, then the
  // final wage base including OT. Second-order effects are flagged for the SME.
  const wageItemsNoOt: WageItem[] = [
    ...earnings.map(({ def }) => ({
      code: def.code,
      character: def.character,
      amountPaise: amounts.get(def.code)!,
    })),
    ...snapshot.oneTime
      .filter((e) => e.kind === 'EARNING')
      .map((e) => ({ code: e.code, character: e.character, amountPaise: e.amountPaise })),
  ];
  const wagesNoOt = computeStatutoryWages(wageItemsNoOt, wagesPack);

  const otRatePerHour = toDecimal(wagesNoOt.statutoryWagesPaise)
    .div(policy.otDivisorDays)
    .div(policy.otHoursPerDay)
    .mul(policy.otMultiplier);
  const otAmount = fromDecimal(otRatePerHour.mul(math.otHours), RoundingMode.HALF_UP);

  if (otAmount > ZERO) {
    lines.push({
      code: 'OVERTIME',
      name: 'Overtime',
      kind: 'EARNING',
      amountPaise: otAmount,
      quantity: math.otHours.toString(),
      rate: fromDecimal(otRatePerHour, RoundingMode.HALF_UP),
      trace: {
        rule: 'OVERTIME',
        formula: `(wages ÷ ${policy.otDivisorDays} ÷ ${policy.otHoursPerDay}) × ${policy.otMultiplier} × otHours`,
        inputs: {
          wagesExcludingOtPaise: wagesNoOt.statutoryWagesPaise.toString(),
          otMinutes: snapshot.attendance.otMinutes,
          otHours: math.otHours.toString(),
          multiplier: policy.otMultiplier,
        },
        notes: [
          'Overtime is excluded from wages (s.2(y)(h)) but counts in the 50% denominator test.',
        ],
      },
    });
  }

  // ── 6. One-time earnings ────────────────────────────────────────────────
  for (const entry of snapshot.oneTime.filter((e) => e.kind === 'EARNING')) {
    lines.push({
      code: entry.code,
      name: entry.name,
      kind: 'EARNING',
      amountPaise: entry.amountPaise,
      trace: entry.trace ?? {
        rule: 'EARNING.oneTime',
        inputs: { amountPaise: entry.amountPaise.toString(), character: entry.character },
        notes: ['One-time entry — not prorated.'],
      },
    });
  }


  // ── 6a. Incentive gross-up (client convention, opt-in, default off) ────
  // One vertical grosses incentive up by a configured rate and charges ESIC
  // on it. The add-on is an EARNING carrying the SAME wage character as its
  // source entry, so every wage base (statutory, gross, configured ESI
  // components) treats it exactly like the incentive it belongs to. Off by
  // default: no line, no exception, no trace change.
  const grossUpRate = policy.incentiveGrossUpRate;
  const grossUpRateValue =
    grossUpRate !== undefined && grossUpRate !== null && /^\d+(\.\d+)?$/.test(grossUpRate)
      ? new Decimal(grossUpRate)
      : new Decimal(0);
  const grossUpCodes = new Set(
    Array.isArray(policy.incentiveGrossUpCodes) && policy.incentiveGrossUpCodes.length > 0
      ? policy.incentiveGrossUpCodes
      : ['INCENTIVE'],
  );
  const grossUps: {
    sourceCode: string;
    code: string;
    amountPaise: Paise;
    character: WageCharacter;
    tdsWage: boolean;
  }[] = [];
  if (grossUpRateValue.gt(0)) {
    for (const entry of snapshot.oneTime.filter(
      (e) => e.kind === 'EARNING' && grossUpCodes.has(e.code),
    )) {
      // Exact decimal math, rounded half-up to paise: never a float.
      const grossUpPaise = fromDecimal(
        toDecimal(entry.amountPaise).mul(grossUpRateValue),
        RoundingMode.HALF_UP,
      );
      if (grossUpPaise <= ZERO) continue;
      grossUps.push({
        sourceCode: entry.code,
        code: `${entry.code}_GROSS_UP`,
        amountPaise: grossUpPaise,
        character: entry.character,
        tdsWage: entry.tdsWage,
      });
      lines.push({
        code: `${entry.code}_GROSS_UP`,
        name: 'Incentive gross-up (client convention)',
        kind: 'EARNING',
        amountPaise: grossUpPaise,
        trace: {
          rule: 'EARNING.incentiveGrossUp',
          formula: `round(${entry.code} × ${grossUpRateValue.toString()})`,
          inputs: {
            rate: grossUpRateValue.toString(),
            incentivePaise: entry.amountPaise.toString(),
            grossUpPaise: grossUpPaise.toString(),
            sourceCode: entry.code,
          },
          notes: [
            'Client convention (RULE): the incentive is grossed up so the ESIC share is charged on the add-on too.',
            "The add-on carries the source entry's wage character, so it enters every wage base exactly like the incentive; a configured ESI component list that names the incentive includes this add-on as well.",
            'Off by default in statutory packs.',
          ],
        },
      });
      exceptions.push({
        code: 'INCENTIVE_GROSS_UP_CONVENTION',
        severity: 'WARNING',
        message:
          'Client convention (RULE): incentive grossed up and included for ESIC; off by default in statutory packs.',
      });
    }
  }

  // ── 6b. FBP (food & beverage) per-day allowance ───────────────────────
  // FBP is a PER-DAY CASH allowance: daily amount times payable days (service
  // days minus LOP). Cash food allowance paid in money is salary and wages —
  // it is not one of the s.2(y) exclusions (free meals are a perquisite only
  // when provided in kind). It therefore enters TDS salary and the wage base
  // with character OTHER_ALLOWANCE; it sits outside the salary structure so
  // it still does not dilute the 50% add-back denominator (F-30).
  const fbpEntries = snapshot.fbp ?? [];
  let fbpAmountTotal = ZERO;
  let fbpPayableDaysTotal = new Decimal('0');
  for (const entry of fbpEntries) {
    const from = (entry.effectiveFrom && entry.effectiveFrom > period.periodStart) ? entry.effectiveFrom : period.periodStart;
    const to = (entry.effectiveTo && entry.effectiveTo < period.periodEnd) ? entry.effectiveTo : period.periodEnd;
    const serviceFrom = from > snapshot.joinDate ? from : snapshot.joinDate;
    const serviceTo = (snapshot.exitDate && snapshot.exitDate < to) ? snapshot.exitDate : to;
    if (serviceFrom > serviceTo) continue;
    let payable = new Decimal('0');
    if (snapshot.days) {
      for (const day of snapshot.days) {
        if (day.date < serviceFrom || day.date > serviceTo) continue;
        if (day.date < snapshot.joinDate) continue;
        if (snapshot.exitDate && day.date > snapshot.exitDate) continue;
        payable = payable.plus(new Decimal(1).minus(lopWeight(day.status)));
      }
    } else {
      const days = daysBetween(serviceFrom, serviceTo);
      payable = new Decimal(days).mul(math.factor);
    }
    const amt = fromDecimal(toDecimal(entry.dailyPaise).mul(payable), RoundingMode.HALF_UP);
    fbpAmountTotal = (fbpAmountTotal + amt) as Paise;
    fbpPayableDaysTotal = fbpPayableDaysTotal.plus(payable);
  }
  if (fbpEntries.length > 0) {
    lines.push({
      code: 'FBP',
      name: 'Food & Beverage Allowance (FBP)',
      kind: 'EARNING',
      amountPaise: fbpAmountTotal,
      wageCharacter: 'OTHER_ALLOWANCE',
      trace: {
        rule: 'FBP.perDay',
        inputs: {
          entries: fbpEntries.length,
          payableDays: fbpPayableDaysTotal.toString(),
        },
        notes: [
          'FBP is a per-day cash allowance, paid for payable days; taxable salary and s.2(y) wages (OTHER_ALLOWANCE), outside the structure denominator.',
        ],
      },
    });
  }

  // ── 7. Statutory wages (final, including overtime) ──────────────────────
  // The incentive gross-up add-ons join the base with their source entry's
  // character, exactly as the incentive itself does (so a configured ESI
  // component list that names the incentive sees the add-on too - added
  // explicitly below - and the statutory base classifies it the same way).
  const wageItems: WageItem[] = [
    ...wageItemsNoOt,
    ...grossUps.map((g) => ({
      code: g.code,
      character: g.character,
      amountPaise: g.amountPaise,
    })),
    ...(otAmount > ZERO
      ? [{ code: 'OVERTIME', character: 'OVERTIME' as const, amountPaise: otAmount }]
      : []),
    ...(fbpAmountTotal > ZERO
      ? [{ code: 'FBP', character: 'OTHER_ALLOWANCE' as const, amountPaise: fbpAmountTotal }]
      : []),
  ];
  const wages = computeStatutoryWages(wageItems, wagesPack);

  if (wages.addBackPaise > ZERO) {
    lines.push({
      code: 'WAGE_ADD_BACK',
      name: 'Wages Add-back (50% rule)',
      kind: 'INFORMATIONAL',
      amountPaise: wages.addBackPaise,
      trace: wages.trace,
    });
  }

  const grossPaise = lines
    .filter((l) => l.kind === 'EARNING')
    .reduce((total, l) => (total + l.amountPaise) as Paise, ZERO);

  // Taxable salary for TDS: all structure earnings, overtime and the rounding
  // adjustment, plus one-time earnings the snapshot marks as taxable.
  // ── Terminal dues & non-cash perquisites prepared BEFORE TDS (F-12/F-37/F-39) ──
  const settlementDues = isSettlementRun(input)
    ? computeSettlementDues({
        snapshot,
        lastDayOfServiceIso: snapshot.exitDate ?? period.periodEnd,
        policy,
        gratuityPack,
        wagesPack,
        fullMonthlyWageItems: earnings.map(({ def }) => ({
          code: def.code,
          character: def.character,
          amountPaise: fromDecimal(scope[def.code]!, RoundingMode.HALF_UP),
        })),
        fullMonthlyS19SalaryInputs: earnings.map(({ def }) => ({
          character: def.character,
          amountPaise: fromDecimal(scope[def.code]!, RoundingMode.HALF_UP) as bigint,
        })),
      })
    : null;

  // Non-cash perquisites become INFORMATIONAL lines (never cash EARNING) whose
  // taxable value feeds TDS. LTA exemption applies once to current-period TDS.
  const perqBridge = computePerquisitesBridge(snapshot.perquisites ?? [], {
    financialYear: tdsPack.payload.financialYear,
    regime: snapshot.tds?.regime ?? 'NEW',
    pack: tdsPack,
  });
  const ltaBridge = computeLtaBridge(snapshot.ltaClaims ?? [], {
    regime: snapshot.tds?.regime ?? 'NEW',
  });
  if (perqBridge.lines.length > 0) {
    lines.push(...perqBridge.lines);
    exceptions.push(...perqBridge.exceptions);
  }
  if (ltaBridge.lines.length > 0) {
    lines.push(...ltaBridge.lines);
    exceptions.push(...ltaBridge.exceptions);
  }

  const nonRecurringTaxableTotal = (
    BigInt(perqBridge.oneTimeTaxablePaise) + BigInt(settlementDues?.nonRecurringTaxablePaise ?? 0n)
  ) as Paise;

  const tdsTaxablePaise = (
    earnings.reduce((total, { def }) => (total + amounts.get(def.code)!) as Paise, ZERO) +
    otAmount +
    lines
      .filter((l) => l.code === 'ROUNDING_ADJUSTMENT')
      .reduce((total, l) => (total + l.amountPaise) as Paise, ZERO) +
    snapshot.oneTime
      .filter((e) => e.kind === 'EARNING' && e.tdsWage)
      .reduce((total, e) => (total + e.amountPaise) as Paise, ZERO) +
    // The gross-up follows its source entry's taxability.
    grossUps
      .filter((g) => g.tdsWage)
      .reduce((total, g) => (total + g.amountPaise) as Paise, ZERO) +
    // Cash FBP is taxable salary; it was previously omitted entirely (F-30).
    fbpAmountTotal
  ) as Paise;

  // ── 8. PF and ESI, per rule-pack segment ────────────────────────────────
  const allocate = (
    total: Paise,
    segments: { from: string; to: string }[],
  ): { from: string; to: string; amountPaise: Paise }[] => {
    if (segments.length === 0) return [];
    // When there are no payable days (e.g. a full-month LOP period that still
    // carries a one-time taxable earning, or a settlement) the wage base is
    // still apportioned across law segments by calendar day share so mid-period
    // statutory changes are not silently collapsed to zero (F-26). The last
    // segment absorbs the rounding residual so the sum equals `total`.
    if (math.payableDays.lte(0)) {
      const allocations: { from: string; to: string; amountPaise: Paise }[] = [];
      let allocated = ZERO;
      segments.forEach((segment, index) => {
        if (index === segments.length - 1) {
          allocations.push({ ...segment, amountPaise: (total - allocated) as Paise });
          return;
        }
        const days = daysBetween(segment.from, segment.to);
        const share = fromDecimal(
          toDecimal(total).mul(days).div(math.daysInPeriod),
          RoundingMode.HALF_UP,
        );
        allocated = (allocated + share) as Paise;
        allocations.push({ ...segment, amountPaise: share });
      });
      return allocations;
    }
    const allocations: { from: string; to: string; amountPaise: Paise }[] = [];
    let allocated = ZERO;
    segments.forEach((segment, index) => {
      if (index === segments.length - 1) {
        // Last segment absorbs the rounding residual so Σ == total exactly.
        allocations.push({ ...segment, amountPaise: (total - allocated) as Paise });
        return;
      }
      const seg = computeSegmentPayableDays({
        days: snapshot.days,
        from: segment.from,
        to: segment.to,
        joinDate: snapshot.joinDate,
        exitDate: snapshot.exitDate,
        totalPayableDays: math.payableDays,
        daysInPeriod: math.daysInPeriod,
        serviceDays: math.serviceDays,
      });
      if (!seg.exact) {
        exceptions.push({
          code: 'SEGMENT_APPORTIONED',
          severity: 'WARNING',
          message:
            `No day-level attendance rows — segment wages for ${segment.from}..${segment.to} were ` +
            `apportioned by day count. Supply snapshot.days for exact mid-period rule changes.`,
        });
      }
      const share = fromDecimal(
        toDecimal(total).mul(seg.payableDays).div(math.payableDays),
        RoundingMode.HALF_UP,
      );
      allocated = (allocated + share) as Paise;
      allocations.push({ ...segment, amountPaise: share });
    });
    return allocations;
  };

  // Coverage start dates (employees.epf_member_from / eps_member_from): cut
  // the pack segments so EPF/EPS coverage is constant inside each segment
  // (EPFO FAQ Q7 Scenario B: existing EPF member enrolled in EPS only from 17
  // Sep 2026) (F-32).
  const epfFrom = snapshot.pf.epfFrom ?? null;
  const epsFrom = snapshot.pf.epsFrom ?? null;
  const dayBefore = (iso: string): string => {
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() - 1);
    return d.toISOString().slice(0, 10);
  };
  const coverageSegments = (() => {
    const cuts = [epfFrom, epsFrom].filter(
      (d): d is string => typeof d === 'string' && d > period.periodStart && d <= period.periodEnd,
    );
    if (cuts.length === 0) return pfSegments;
    const out: typeof pfSegments = [];
    for (const seg of pfSegments) {
      const inner = [...new Set(cuts.filter((c) => c > seg.from && c <= seg.to))].sort();
      let start = seg.from;
      for (const cut of inner) {
        out.push({ ...seg, from: start, to: dayBefore(cut) });
        start = cut;
      }
      out.push({ ...seg, from: start, to: seg.to });
    }
    return out;
  })();

  versions.PF = [...new Set(coverageSegments.map((s) => s.pack.version))].join('+');
  const pfAllocated = allocate(
    wages.statutoryWagesPaise,
    coverageSegments.map((s) => ({ from: s.from, to: s.to })),
  );
  const pf = computePf({
    applicable: snapshot.pf.applicable,
    wageBasis: snapshot.pf.wageBasis,
    epsEligible: snapshot.pf.epsEligible,
    vpfRate: snapshot.pf.vpfRate,
    segments: pfAllocated.map((allocation, index) => ({
      from: allocation.from,
      to: allocation.to,
      wagesPaise: allocation.amountPaise,
      pack: coverageSegments[index]!.pack,
      daysInPeriod: math.daysInPeriod,
      serviceDays: serviceDaysInRange({
        from: allocation.from,
        to: allocation.to,
        joinDate: snapshot.joinDate,
        exitDate: snapshot.exitDate,
      }),
      covered: snapshot.pf.applicable && (epfFrom === null || allocation.from >= epfFrom),
      epsCovered: snapshot.pf.applicable && snapshot.pf.epsEligible && (epsFrom === null || allocation.from >= epsFrom),
    })) as PfSegmentInput[],
  });
  lines.push(...pf.lines);

  versions.ESI = esiSegments.map((s) => s.pack.version).join('+');
  // The ESI base is a DATA choice: the Code says s.2(88) wages, the (stale)
  // ESIC portal still says gross including HRA/OT/conveyance.
  // The base is PACK DATA, so it may differ per segment (a mid-period change of
  // interpretation). Each segment draws on its own base rather than inheriting
  // the first segment's choice.
  const esiRanges = esiSegments.map((s) => ({ from: s.from, to: s.to }));
  // A configured component list is an explicit CLIENT CONVENTION (e.g.
  // Basic+DA + Other + Incentive). It is opt-in policy data, never a branch
  // on tenant, and it is recorded on the ESI trace and as a warning so the
  // difference from the statutory base is never hidden.
  const esiComponentCodes = Array.isArray(policy.esiWageComponents)
    ? [...new Set(policy.esiWageComponents.filter((code) => code.length > 0))]
    : [];
  const esiUsesComponents = esiComponentCodes.length > 0;
  const esiUsesGross = !esiUsesComponents && esiSegments.some((s) => s.pack.payload.base === 'GROSS_EARNINGS');
  const esiUsesStatutory = !esiUsesComponents && esiSegments.some((s) => s.pack.payload.base !== 'GROSS_EARNINGS');
  const esiGrossAllocated = esiUsesGross ? allocate(grossPaise, esiRanges) : [];
  const esiStatutoryAllocated = esiUsesStatutory ? allocate(wages.statutoryWagesPaise, esiRanges) : [];
  let esiComponentTotal: Paise | null = null;
  let esiAllocated: Array<{ from: string; to: string; amountPaise: Paise }>;
  if (esiUsesComponents) {
    // Exact bigint paise: prorated structure earnings for the listed codes
    // plus every one-time EARNING entry whose code is listed. Deductions and
    // unnamed components never enter the base.
    const codeSet = new Set(esiComponentCodes);
    let base = ZERO;
    for (const { def } of earnings) {
      if (codeSet.has(def.code)) base = (base + amounts.get(def.code)!) as Paise;
    }
    for (const entry of snapshot.oneTime) {
      if (entry.kind === 'EARNING' && codeSet.has(entry.code)) base = (base + entry.amountPaise) as Paise;
    }
    // The incentive gross-up belongs to the same base as the incentive it was
    // computed from: when the source code is listed, its add-on is listed too.
    for (const grossUp of grossUps) {
      if (codeSet.has(grossUp.sourceCode)) base = (base + grossUp.amountPaise) as Paise;
    }
    esiComponentTotal = base;
    const allocated = allocate(base, esiRanges);
    esiAllocated = esiSegments.map((_, index) => ({
      from: esiRanges[index]!.from,
      to: esiRanges[index]!.to,
      amountPaise: allocated[index]!.amountPaise,
    }));
  } else {
    esiAllocated = esiSegments.map((segment, index) => ({
      from: segment.from,
      to: segment.to,
      amountPaise:
        segment.pack.payload.base === 'GROSS_EARNINGS'
          ? esiGrossAllocated[index]!.amountPaise
          : esiStatutoryAllocated[index]!.amountPaise,
    }));
  }
  const esi = computeEsi({
    applicable: snapshot.esi.applicable,
    disabled: snapshot.esi.disabled === true,
    segments: esiAllocated.map((allocation, index) => ({
      from: allocation.from,
      to: allocation.to,
      wagesPaise: allocation.amountPaise,
      pack: esiSegments[index]!.pack,
      daysInPeriod: math.daysInPeriod,
      serviceDays: serviceDaysInRange({
        from: allocation.from,
        to: allocation.to,
        joinDate: snapshot.joinDate,
        exitDate: snapshot.exitDate,
      }),
    })) as EsiSegmentInput[],
    convention:
      esiComponentTotal !== null
        ? {
            label: 'COMPONENTS',
            components: esiComponentCodes,
            basePaise: esiComponentTotal,
            statutoryBasePaise: wages.statutoryWagesPaise,
          }
        : undefined,
  });
  lines.push(...esi.lines);
  if (esiComponentTotal !== null && esiComponentTotal !== wages.statutoryWagesPaise) {
    exceptions.push({
      code: 'ESI_CONVENTION_BASE',
      severity: 'WARNING',
      message:
        `Client convention: ESI wage base is the configured components (${esiComponentCodes.join(', ')}) = ` +
        `${esiComponentTotal.toString()} paise, against statutory wages of ${wages.statutoryWagesPaise.toString()} paise ` +
        '— a RULE difference from the published pack. Confirm the convention with the client.',
    });
  }
  // Owner decision 7: NAPS/NATS apprentices carry every statutory flag off
  // until the SME decides, and payroll must SAY SO loudly on the run (a
  // warning the approver has to acknowledge by code, never a silent zero).
  if (snapshot.employmentType === 'APPRENTICE_NAPS' || snapshot.employmentType === 'APPRENTICE_NATS') {
    exceptions.push({
      code: 'APPRENTICE_STATUTORY_OFF',
      severity: 'WARNING',
      message:
        `${snapshot.employmentType} apprentice: PF, ESI, PT, LWF and gratuity are OFF by policy ` +
        '(owner decision 7) pending SME sign-off. Verify engagement and statutory treatment before approving.',
    });
  }
  if (esi.crossedLimit) {
    exceptions.push({
      code: 'ESI_LIMIT_CROSSED',
      severity: 'WARNING',
      message:
        'Wages exceed the ESI limit — coverage continues only until the end of the contribution ' +
        'period (Apr–Sep / Oct–Mar). Confirm the eligibility flag.',
    });
  }

  // ── 9. PT and LWF ───────────────────────────────────────────────────────
  const month = monthOf(period.periodEnd);
  // A manual override REPLACES the pack's PT decision (slab, exemption,
  // missing input): the operator entered the amount with a reason, so the
  // pack is only a fallback. Running before - and instead of - computePt is
  // also why an unencoded state does not refuse the run.
  const pt =
    ptOverridePaise !== null
      ? {
          amountPaise: ptOverridePaise,
          slabBasis: 'MONTHLY' as const,
          slabInputPaise: ptOverridePaise,
          variantFallback: false,
          missingInput: null,
          lines: [
            {
              code: 'PT',
              name: 'Professional Tax',
              kind: 'DEDUCTION' as const,
              amountPaise: ptOverridePaise,
              trace: {
                rule: 'PT.manualOverride',
                formula: 'operator-entered amount',
                inputs: {
                  manualOverride: true,
                  overridePaise: ptOverridePaise.toString(),
                  overrideReason: snapshot.pt.manualOverrideReason ?? '',
                  state: snapshot.state,
                },
                notes: [
                  'Manual professional-tax override applied by the operator with a recorded reason.',
                  ptPack
                    ? `State pack ${ptPack.version} for ${snapshot.state} was overridden (client convention, RULE).`
                    : `No PT state pack covers ${snapshot.state}; the manual override supplied the amount (client convention, RULE).`,
                ],
              },
            },
          ],
        }
      : computePt({
          grossPaise,
          statutoryWagesPaise: wages.statutoryWagesPaise,
          exempt: snapshot.pt.exempt,
          exemptReason: snapshot.pt.exemptReason,
          gender: snapshot.pt.gender,
          ageYears: snapshot.pt.ageYears,
          month,
          pack: ptPack!,
        });
  lines.push(...pt.lines);
  if (ptOverridePaise !== null) {
    exceptions.push({
      code: 'PT_MANUAL_OVERRIDE',
      severity: 'WARNING',
      message:
        'Manual PT override applied by operator with recorded reason — client convention (RULE), not state pack value.',
    });
  }
  if (pt.missingInput !== null) {
    // The pack NEEDS a datum this employee does not have (Maharashtra splits PT
    // by gender, Karnataka exempts at 60+). Charging the default slab would be
    // a guess about a real person's tax, so the run is refused instead.
    exceptions.push({
      code: 'PT_INPUT_MISSING',
      severity: 'BLOCKER',
      message:
        `Professional tax in this state needs the employee's ${
          pt.missingInput === 'GENDER' ? 'gender' : 'date of birth'
        } and the employee master does not carry it. ` +
        'Complete the master data before approving the run - the engine will not guess a slab.',
    });
  }
  if (pt.variantFallback) {
    exceptions.push({
      code: 'PT_VARIANT_FALLBACK',
      severity: 'WARNING',
      message:
        `No professional-tax variant matched gender "${snapshot.pt.gender}" / age ` +
        `${snapshot.pt.ageYears === null ? 'unknown' : snapshot.pt.ageYears.toString()}. The default ` +
        'variant was applied — correct the employee master data before approving the run.',
    });
  }
  if (pt.slabBasis !== 'MONTHLY' && pt.amountPaise > ZERO) {
    const basis = basisPeriodFor(pt.slabBasis, period.periodEnd);
    const partialService =
      basis !== null &&
      ((snapshot.joinDate > basis.from) ||
        (snapshot.exitDate !== null && snapshot.exitDate < basis.to));
    const lopAffectsBasis = math.lopDays.gt(0);
    if (partialService || lopAffectsBasis) {
      exceptions.push({
        code: 'PT_BASIS_PROJECTED',
        severity: 'WARNING',
        message:
          `Professional tax was assessed on ${pt.slabBasis.toLowerCase()} income projected from this ` +
          'month (×6 / ×12)' +
          (partialService ? ' and the employee was not in service for the whole basis period' : '') +
          (lopAffectsBasis ? ' and the month carries loss of pay' : '') +
          '. Verify the slab against the actual income for that period.',
      });
    }
  }

  // LWF: the manual override replaces the pack's EMPLOYEE deduction; the
  // pack's employer share (an establishment obligation, and what the run-level
  // minimum reads) is kept when a pack exists. With no pack at all the
  // override is the only line.
  const lwfLines =
    lwfOverridePaise !== null
      ? [
          {
            code: 'LWF_EMPLOYEE',
            name: 'Labour Welfare Fund (Employee)',
            kind: 'DEDUCTION' as const,
            amountPaise: lwfOverridePaise,
            trace: {
              rule: 'LWF.manualOverride',
              formula: 'operator-entered amount',
              inputs: {
                manualOverride: true,
                overridePaise: lwfOverridePaise.toString(),
                overrideReason: snapshot.lwf.manualOverrideReason ?? '',
                state: snapshot.state,
              },
              notes: [
                'Manual labour-welfare-fund override applied by the operator with a recorded reason.',
                lwfPack
                  ? `State pack ${lwfPack.version} for ${snapshot.state} was overridden for the employee share (client convention, RULE).`
                  : `No LWF state pack covers ${snapshot.state}; the manual override supplied the amount (client convention, RULE).`,
              ],
            },
          },
          ...(lwfPack
            ? computeLwf({
                grossPaise,
                exempt: snapshot.lwf.exempt,
                supervisory: snapshot.lwf.supervisory,
                month,
                pack: lwfPack,
              }).filter((line) => line.kind !== 'DEDUCTION')
            : []),
        ]
      : computeLwf({
          grossPaise,
          exempt: snapshot.lwf.exempt,
          supervisory: snapshot.lwf.supervisory,
          month,
          pack: lwfPack!,
        });
  lines.push(...lwfLines);
  if (lwfOverridePaise !== null) {
    exceptions.push({
      code: 'LWF_MANUAL_OVERRIDE',
      severity: 'WARNING',
      message:
        'Manual LWF override applied by operator with recorded reason — client convention (RULE), not state pack value.',
    });
  }

  // ── 10. Income tax ──────────────────────────────────────────────────────
  if (snapshot.tds) {
    const monthlyExemptions: Partial<Record<ExemptionKind, Paise>> = {};
    const addExemption = (kind: ExemptionKind, amount: Paise) => {
      monthlyExemptions[kind] = ((monthlyExemptions[kind] ?? ZERO) + amount) as Paise;
    };

    const hraReceived = earnings
      .filter(({ def }) => def.exemptUnder === 'HRA')
      .reduce((total, { def }) => (total + amounts.get(def.code)!) as Paise, ZERO);

    for (const { def } of earnings) {
      if (def.exemptUnder === 'NONE') continue;
      const amount = amounts.get(def.code)!;

      if (def.exemptUnder === 'HRA') {
        addExemption(
          'HRA',
          snapshot.tds.hra
            ? computeHraExemption({
                hraReceivedPaise: hraReceived,
                // Rule 279(2)(b): salary = basic + DA only; retaining allowance
                // (and every other allowance) is excluded (F-34).
                monthlySalaryPaise: wages.hraSalaryPaise,
                monthlyRentPaise: snapshot.tds.hra.monthlyRentPaise,
                city: snapshot.tds.hra.city,
                pack: tdsPack,
              })
            : ZERO,
        );
        continue;
      }

      const rule = tdsPack.payload.exemptions[def.exemptUnder];
      let cap = rule.monthlyCapPaise;
      if (cap !== null && rule.perChild) {
        const children = rule.maxChildren === null
          ? snapshot.tds.childrenCount
          : Math.min(snapshot.tds.childrenCount, rule.maxChildren);
        cap = (cap * BigInt(Math.max(0, children))) as Paise;
      }
      addExemption(def.exemptUnder, cap === null ? amount : amount < cap ? amount : cap);
    }

    const tds = computeMonthlyTds({
      input: snapshot.tds,
      currentMonthTaxablePaise: tdsTaxablePaise,
      monthlyExemptions,
      currentMonthPtPaise: pt.amountPaise,
      // Statutory salary base for the s.124 NPS cap (basic + DA, no retaining).
      projectedAnnualSalaryPaise: fromDecimal(toDecimal(wages.hraSalaryPaise).mul(12), RoundingMode.HALF_UP),
      pack: tdsPack,
      monthlyRecurringPerquisitePaise: perqBridge.recurringMonthlyPaise,
      nonRecurringTaxablePaise: nonRecurringTaxableTotal,
      nonRecurringExemptionPaise: ltaBridge.exemptThisPeriodPaise,
    });
    for (const w of tds.warnings ?? []) {
      exceptions.push({
        code: w,
        severity: 'WARNING',
        message: TDS_WARNING_MESSAGES[w] ?? w,
      });
    }
    lines.push({
      code: 'TDS',
      name: 'Income Tax (TDS)',
      kind: 'DEDUCTION',
      amountPaise: tds.tdsPaise,
      trace: tds.trace,
    });
  } else if (tdsTaxablePaise > ZERO || nonRecurringTaxableTotal > ZERO || perqBridge.recurringMonthlyPaise > ZERO) {
    exceptions.push({
      code: 'TDS_INPUT_MISSING',
      severity: 'WARNING',
      message: 'Employee has taxable salary but no TDS declaration — no tax deducted this period.',
    });
  }

  // ── 11. Loans and one-time deductions ───────────────────────────────────
  for (const emi of snapshot.loans) {
    lines.push({
      code: emi.code,
      name: emi.name,
      kind: 'DEDUCTION',
      amountPaise: emi.amountPaise,
      trace: { rule: 'LOAN.emi', inputs: { amountPaise: emi.amountPaise.toString() } },
    });
  }
  for (const entry of snapshot.oneTime.filter((e) => e.kind === 'DEDUCTION')) {
    lines.push({
      code: entry.code,
      name: entry.name,
      kind: 'DEDUCTION',
      amountPaise: entry.amountPaise,
      ...(entry.statutoryDeduction === true ? { statutoryDeduction: true } : {}),
      trace: entry.trace ?? { rule: 'DEDUCTION.oneTime', inputs: { amountPaise: entry.amountPaise.toString() } },
    });
  }

  // ── 11b. Wage deduction waterfall (Code on Wages s.18(3), s.19, s.23;
  //        Wages (Central) Rules 2026 Rules 13, 16-19) ─────────────────────
  // Other-law levies (PF, ESI, PT, LWF, TDS) are deducted in full outside the
  // s.18(2) pool. Every other deduction is requested from the waterfall, which
  // applies it only up to the lawful cap (50% of wages AND net availability),
  // reduces the actual DEDUCTION line to the amount applied, and reports the
  // unapplied part as a Rule 13 carry-forward. Previously the engine flagged
  // the excess but still deducted the full amount from net pay (F-29).
  const STATUTORY_DEDUCTIONS = new Set(['PF_EMPLOYEE', 'VPF', 'ESI_EMPLOYEE', 'PT', 'LWF_EMPLOYEE', 'TDS']);
  const isStatutoryDeductionCode = (code: string, flagged?: boolean): boolean => {
    if (flagged === true) return true;
    const bare = code.startsWith('ARREARS_') ? code.slice('ARREARS_'.length) : code;
    return STATUTORY_DEDUCTIONS.has(bare);
  };
  const statutoryLevyDeductionsPaise = lines
    .filter((l) => l.kind === 'DEDUCTION' && isStatutoryDeductionCode(l.code, l.statutoryDeduction))
    .reduce((total, l) => (total + l.amountPaise) as Paise, ZERO);
  const nonStatutoryLines = lines.filter(
    (l) => l.kind === 'DEDUCTION' && !isStatutoryDeductionCode(l.code, l.statutoryDeduction),
  );
  const nonStatutoryDeductions = nonStatutoryLines.reduce(
    (total, l) => (total + l.amountPaise) as Paise,
    ZERO,
  );
  if (nonStatutoryLines.length > 0) {
    const capRatioPpm = BigInt(
      fromDecimal(new Decimal(wagesPack.payload.deductionCapRatio).mul(1_000_000), RoundingMode.HALF_UP),
    );
    const requests = nonStatutoryLines.map((line, index) => {
      const upper = line.code.toUpperCase();
      const category: S18Category =
        upper.includes('LOAN') || upper.includes('ADVANCE') ? 'ADVANCE' : 'S18_OTHER';
      return {
        code: line.code,
        requestedPaise: BigInt(line.amountPaise),
        category,
        priority: index,
      };
    });
    const minimumNet = policy.minimumNetPaise ?? null;
    const waterfall = applyWageDeductionsWaterfall({
      grossPaise: BigInt(grossPaise),
      wagesPaise: BigInt(wages.statutoryWagesPaise),
      statutoryLevyDeductionsPaise: BigInt(statutoryLevyDeductionsPaise),
      paymentDateIso: period.periodEnd,
      capRatioPpm,
      ...(minimumNet !== null && BigInt(minimumNet) > 0n ? { netFloorPaise: BigInt(minimumNet) } : {}),
      requests,
    });

    // Apply the waterfall's decision back onto the actual deduction lines.
    const byCode = new Map<string, (typeof waterfall.items)[number][]>();
    for (const item of waterfall.items) {
      const queue = byCode.get(item.code) ?? [];
      queue.push(item);
      byCode.set(item.code, queue);
    }
    let totalDeferred = ZERO;
    let totalExpired = ZERO;
    for (const line of nonStatutoryLines) {
      const item = byCode.get(line.code)?.shift();
      if (!item) continue;
      line.amountPaise = item.appliedPaise as Paise;
      if (item.deferredPaise > 0n) totalDeferred = (totalDeferred + item.deferredPaise) as Paise;
      if (item.expiredOrWrittenOffPaise > 0n) totalExpired = (totalExpired + item.expiredOrWrittenOffPaise) as Paise;
      line.trace = {
        ...line.trace,
        rule: line.trace?.rule ?? 'WAGES.deductionWaterfall',
        inputs: {
          ...(line.trace?.inputs ?? {}),
          requestedPaise: item.requestedPaise.toString(),
          appliedPaise: item.appliedPaise.toString(),
          deferredPaise: item.deferredPaise.toString(),
          expiredOrWrittenOffPaise: item.expiredOrWrittenOffPaise.toString(),
        },
        notes: [
          ...(line.trace?.notes ?? []),
          ...item.reasons,
          ...(item.deferredPaise > 0n
            ? [`Deferred ${item.deferredPaise} paise to a subsequent wage period (Rule 13 carry-forward).`]
            : []),
        ],
      };
    }

    for (const warning of waterfall.warnings) {
      if (warning.code === 'DEDUCTION_DEFERRED') continue;
      exceptions.push({
        code: warning.code,
        severity: 'WARNING',
        message: warning.message,
      });
    }
    if (totalDeferred > ZERO) {
      exceptions.push({
        code: 'DEDUCTION_CAP_EXCEEDED',
        severity: 'WARNING',
        message:
          `Non-statutory deductions requested (${nonStatutoryDeductions.toString()} paise) exceeded the ` +
          `lawful limit (${waterfall.s18CapPaise.toString()} paise s.18(3) cap; statutory levies ` +
          `${statutoryLevyDeductionsPaise.toString()} paise). ${totalDeferred.toString()} paise deferred — ` +
          `s.18(3) read with Rule 13, Wages (Central) Rules 2026.`,
      });
      lines.push({
        code: 'DEDUCTION_CARRY_FORWARD',
        name: 'Deduction Carry-forward (excess over cap)',
        kind: 'INFORMATIONAL',
        amountPaise: totalDeferred,
        trace: {
          rule: 'WAGES.deductionCap',
          rulePack: { code: wagesPack.code, version: wagesPack.version },
          inputs: {
            nonStatutoryDeductionsPaise: nonStatutoryDeductions.toString(),
            capPaise: waterfall.s18CapPaise.toString(),
            deferredPaise: totalDeferred.toString(),
          },
          notes: ['Not deducted this period — carry forward and recover in a subsequent wage period.'],
        },
      });
    }
    if (totalExpired > ZERO) {
      exceptions.push({
        code: 'DEDUCTION_NOT_RECOVERABLE',
        severity: 'WARNING',
        message: `${totalExpired.toString()} paise of requested deductions are barred by law and must not be carried forward.`,
      });
      lines.push({
        code: 'DEDUCTION_WRITTEN_OFF',
        name: 'Deduction not recoverable (statutory bar / expiry)',
        kind: 'INFORMATIONAL',
        amountPaise: totalExpired,
        trace: {
          rule: 'WAGES.deductionBarred',
          inputs: { writtenOffPaise: totalExpired.toString() },
          notes: ['Never carried forward — see s.19(4), s.19(6), s.23(a) Code on Wages.'],
        },
      });
    }
  }

  // ── 12. Employer provisions (monthly runs only) ────────────────────────
  if (!isBonusRun(input)) {
    lines.push(
      ...computeGratuityProvision({
        gratuityBasePaise: wages.statutoryWagesPaise,
        rate: policy.gratuityProvisionRate,
        eligible: snapshot.gratuity.eligible,
        pack: gratuityPack,
      }),
    );

    const bonusEligibleByWages =
      wages.statutoryWagesPaise <= bonusPack.payload.eligibilityWageCeilingPaise;
    const bonusDaysWorkedInYear =
      snapshot.bonus.daysWorkedInYear === null
        ? null
        : snapshot.bonus.daysWorkedInYear + math.serviceDays;
    const bonusEligibleByDays =
      bonusDaysWorkedInYear === null || bonusDaysWorkedInYear >= bonusPack.payload.eligibilityDays;
    if (snapshot.bonus.daysWorkedInYear === null) {
      exceptions.push({
        code: 'BONUS_DAYS_UNKNOWN',
        severity: 'WARNING',
        message:
          'Days worked in the accounting year not supplied — the 30-day statutory bonus eligibility ' +
          'test could not be applied.',
      });
    }
    if (bonusEligibleByWages && bonusEligibleByDays) {
      const bonusBase =
        wages.statutoryWagesPaise > bonusPack.payload.calculationWageCeilingPaise
          ? bonusPack.payload.calculationWageCeilingPaise
          : wages.statutoryWagesPaise;
      lines.push(
        ...computeBonusProvision({
          bonusBasePaise: bonusBase,
          rate: policy.bonusProvisionRate,
          pack: bonusPack,
        }),
      );
    }
  }

  // ── 12b. Statutory bonus payment (annual bonus run only) ───────────────
  if (isBonusRun(input)) {
    const bonusEligibleByWages =
      wages.statutoryWagesPaise <= bonusPack.payload.eligibilityWageCeilingPaise;
    const bonusDaysWorkedInYear =
      snapshot.bonus.daysWorkedInYear === null
        ? null
        : snapshot.bonus.daysWorkedInYear + math.serviceDays;
    const bonusEligibleByDays =
      bonusDaysWorkedInYear === null || bonusDaysWorkedInYear >= bonusPack.payload.eligibilityDays;

    const bonusBase =
      wages.statutoryWagesPaise > bonusPack.payload.calculationWageCeilingPaise
        ? bonusPack.payload.calculationWageCeilingPaise
        : wages.statutoryWagesPaise;

    if (bonusEligibleByWages && bonusEligibleByDays) {
      const rate = bonusPack.payload.minRate;
      const amount = fromDecimal(toDecimal(bonusBase).mul(rate), RoundingMode.HALF_UP);
      lines.push({
        code: 'STATUTORY_BONUS',
        name: 'Statutory Bonus',
        kind: 'EARNING',
        amountPaise: amount,
        trace: {
          rule: 'BONUS.payout',
          rulePack: { code: bonusPack.code, version: bonusPack.version },
          formula: `round(bonusBase x ${rate})`,
          inputs: {
            statutoryWagesPaise: wages.statutoryWagesPaise.toString(),
            bonusBasePaise: bonusBase.toString(),
            rate,
            daysWorkedInYear: bonusDaysWorkedInYear,
            eligibilityWageCeilingPaise: bonusPack.payload.eligibilityWageCeilingPaise.toString(),
            calculationWageCeilingPaise: bonusPack.payload.calculationWageCeilingPaise.toString(),
          },
          notes: ['Statutory bonus paid under the Code on Wages cycle.'],
        },
      });
    } else {
      const reasons: string[] = [];
      if (!bonusEligibleByWages) {
        reasons.push(
          `statutory wages ${wages.statutoryWagesPaise.toString()} paise exceed the eligibility ceiling ${bonusPack.payload.eligibilityWageCeilingPaise.toString()} paise`,
        );
      }
      if (!bonusEligibleByDays) {
        reasons.push(
          `days worked in the accounting year ${bonusDaysWorkedInYear} is below the ${bonusPack.payload.eligibilityDays}-day eligibility`,
        );
      }
      const reason = reasons.join('; ');
      lines.push({
        code: 'STATUTORY_BONUS',
        name: 'Statutory Bonus (not payable)',
        kind: 'INFORMATIONAL',
        amountPaise: ZERO,
        trace: {
          rule: 'BONUS.payout',
          rulePack: { code: bonusPack.code, version: bonusPack.version },
          formula: 'not payable',
          inputs: {
            statutoryWagesPaise: wages.statutoryWagesPaise.toString(),
            daysWorkedInYear: bonusDaysWorkedInYear,
          },
          notes: [`Not payable: ${reason}`],
        },
      });
      exceptions.push({
        code: 'BONUS_NOT_ELIGIBLE',
        severity: 'WARNING',
        message: `Statutory bonus not payable: ${reason}.`,
      });
    }
  }

  // ── 13. Terminal dues (already computed once before TDS above) ─────────────
  if (settlementDues !== null) {
    lines.push(...settlementDues.lines);
    exceptions.push(...settlementDues.exceptions);
  }

  const lopImpactPaise = fromDecimal(lopImpact, RoundingMode.HALF_UP);
  if (lopImpactPaise > ZERO) {
    lines.push({
      code: 'LOP_IMPACT',
      name: 'Loss of Pay (impact)',
      kind: 'INFORMATIONAL',
      amountPaise: lopImpactPaise,
      trace: {
        rule: 'PRORATION.lop',
        formula: 'Σ(monthly − prorated) over proratable earnings',
        inputs: {
          lopDays: math.lopDays.toString(),
          nonServiceDays: math.nonServiceDays,
          divisor: policy.lopModel === 'CALENDAR_DAYS' ? math.daysInPeriod : policy.lopDivisor,
        },
        notes: ['Shown for explanation — earnings are already prorated, so this is NOT deducted again.'],
      },
    });
  }

  // ── 14. Totals and exceptions ───────────────────────────────────────────
  const finalGrossPaise = lines
    .filter((l) => l.kind === 'EARNING')
    .reduce((total, l) => (total + l.amountPaise) as Paise, ZERO);
  const employeeDeductionsPaise = lines
    .filter((l) => l.kind === 'DEDUCTION')
    .reduce((total, l) => (total + l.amountPaise) as Paise, ZERO);
  const employerContributionsPaise = lines
    .filter((l) => l.kind === 'EMPLOYER')
    .reduce((total, l) => (total + l.amountPaise) as Paise, ZERO);
  const netPaise = (finalGrossPaise - employeeDeductionsPaise) as Paise;

  if (netPaise < ZERO) {
    exceptions.push({
      code: 'NEGATIVE_NET',
      severity: 'BLOCKER',
      message: `Net pay is negative (${netPaise.toString()} paise). Deductions exceed earnings.`,
    });
  }
  if (policy.minimumNetPaise !== null && policy.minimumNetPaise !== undefined && netPaise < BigInt(policy.minimumNetPaise)) {
    exceptions.push({
      code: 'MINIMUM_NET_BREACH',
      severity: 'WARNING',
      message: `Net pay is below the configured floor of ${policy.minimumNetPaise.toString()} paise.`,
    });
  }

  // F-45: the outputHash used to cover money only, so two runs with identical
  // amounts but a different wage base, proration factor, rule-pack version,
  // deduction character or blocker set shared a hash. It now pins the whole
  // decision surface (still deterministic and order-stable).
  const outputHash = hashFn({
    hashVersion,
    engineVersion,
    lines: lines.map((l) => ({
      code: l.code,
      kind: l.kind,
      amountPaise: l.amountPaise,
      ...(l.wageCharacter ? { wageCharacter: l.wageCharacter } : {}),
      ...(l.statutoryDeduction === true ? { statutoryDeduction: true } : {}),
    })),
    grossPaise: finalGrossPaise,
    employeeDeductionsPaise,
    netPaise,
    employerContributionsPaise,
    statutoryWagesPaise: wages.statutoryWagesPaise,
    paymentWagesPaise: wages.paymentWagesPaise,
    wageAddBackPaise: wages.addBackPaise,
    payableDays: math.payableDays.toString(),
    lopDays: math.lopDays.toString(),
    factor: math.factor.toString(),
    rulePackVersions: versions,
    exceptions: exceptions.map((e) => ({ code: e.code, severity: e.severity })),
  });

  return {
    employeeId: snapshot.employeeId,
    employeeCode: snapshot.employeeCode,
    lines,
    grossPaise: finalGrossPaise,
    employeeDeductionsPaise,
    netPaise,
    employerContributionsPaise,
    lopImpactPaise,
    payableDays: math.payableDays.toString(),
    lopDays: math.lopDays.toString(),
    factor: math.factor.toString(),
    statutoryWagesPaise: wages.statutoryWagesPaise,
    paymentWagesPaise: wages.paymentWagesPaise,
    wageAddBackPaise: wages.addBackPaise,
    rulePackVersions: versions,
    engineVersion,
    inputHash,
    outputHash,
    hashVersion,
    exceptions,
  };
}

/** Per-state establishment-level LWF minimum check for one run. */
export interface LwfEstablishmentMinimum {
  state: string;
  packVersion: string;
  /** Statutory minimum employer contribution per establishment per period. */
  minimumPaise: Paise;
  /** What the per-employee collection came to. */
  collectedPaise: Paise;
  /** Top-up the employer still owes to reach the minimum. */
  shortfallPaise: Paise;
}

export interface RunResult {
  results: PayrollResult[];
  totalGrossPaise: Paise;
  totalDeductionsPaise: Paise;
  totalNetPaise: Paise;
  totalEmployerPaise: Paise;
  /** Raw EPF admin charges before the establishment-level monthly minimum. */
  pfAdminRawPaise: Paise;
  /** Shortfall that must be topped up to meet the establishment minimum (0 when not binding). */
  pfAdminTopUpPaise: Paise;
  /** Employer LWF top-ups needed to reach establishment minimums. */
  lwfEmployerMinTopUpPaise: Paise;
  lwfEstablishmentMinimums: LwfEstablishmentMinimum[];
  blockers: { employeeCode: string; code: string; message: string; scope?: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
  runHash: string;
}

/** Compute a whole run. Any BLOCKER means the run cannot be approved. */
/**
 * Compute a whole run.
 *
 * PURE and DETERMINISTIC: the same inputs and the same rule packs give the
 * same numbers and the same hash, with no clock and no I/O. This is the
 * synchronous form, and it is what the worker and every test use.
 */
export function computePayrollRun(
  inputs: readonly ComputeInput[],
  rulePacks: readonly RulePack[],
): RunResult {
  if (inputs.length === 0) {
    return {
      results: [],
      totalGrossPaise: ZERO,
      totalDeductionsPaise: ZERO,
      totalNetPaise: ZERO,
      totalEmployerPaise: ZERO,
      pfAdminRawPaise: ZERO,
      pfAdminTopUpPaise: ZERO,
      lwfEmployerMinTopUpPaise: ZERO,
      lwfEstablishmentMinimums: [],
      blockers: [],
      warnings: [],
      runHash: hashObject([]),
    };
  }

  const results = inputs.map(computeEmployeePayroll);
  return assembleRun(inputs, results, rulePacks);
}

/**
 * Compute a whole run, YIELDING to the event loop between employees.
 *
 * WHY: a preview of a hundred employees is about a second and a half of
 * straight-line CPU. On a single-threaded server that is a second and a half in
 * which NOBODY else is served - the noisy-neighbour drill measured a quiet
 * tenant's read p95 at 4.4 s while another tenant previewed. The fix is not
 * to compute less; it is to let the loop breathe between employees.
 *
 * The OUTPUT IS IDENTICAL - the same results, the same totals, the same
 * hash - because the aggregation is the same code. This is a scheduling
 * concern, not an arithmetic one: still no clock, still no I/O, still the same
 * input gives the same output.
 */
export async function computePayrollRunAsync(
  inputs: readonly ComputeInput[],
  rulePacks: readonly RulePack[],
  options: { yieldEvery?: number } = {},
): Promise<RunResult> {
  if (inputs.length === 0) {
    return {
      results: [],
      totalGrossPaise: ZERO,
      totalDeductionsPaise: ZERO,
      totalNetPaise: ZERO,
      totalEmployerPaise: ZERO,
      pfAdminRawPaise: ZERO,
      pfAdminTopUpPaise: ZERO,
      lwfEmployerMinTopUpPaise: ZERO,
      lwfEstablishmentMinimums: [],
      blockers: [],
      warnings: [],
      runHash: hashObject([]),
    };
  }

  const every = Math.max(1, options.yieldEvery ?? 5);
  const results: PayrollResult[] = [];
  for (const input of inputs) {
    results.push(computeEmployeePayroll(input));
    if (results.length % every === 0) {
      // Hand the loop back: the next request (another tenant's read) runs
      // while this preview waits.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return assembleRun(inputs, results, rulePacks);
}

/** The aggregation both forms share: totals, warnings, and the run hash. */
function assembleRun(
  inputs: readonly ComputeInput[],
  results: PayrollResult[],
  rulePacks: readonly RulePack[],
): RunResult {
  const blockers: RunResult['blockers'] = [];
  const warnings: RunResult['warnings'] = [];
  for (const result of results) {
    for (const exception of result.exceptions) {
      const target = exception.severity === 'BLOCKER' ? blockers : warnings;
      target.push({ employeeCode: result.employeeCode, code: exception.code, message: exception.message });
    }
  }

  const pfAdminRawPaise = results.reduce((total, result) => {
    const admin = result.lines.find((l) => l.code === 'PF_ADMIN');
    return (total + (admin?.amountPaise ?? ZERO)) as Paise;
  }, ZERO);

  // Establishment-level minimum: ₹500 with contributing members, ₹75 without.
  const hasContributingMember = results.some((r) => r.lines.some((l) => l.code === 'PF_EMPLOYEE'));
  // The establishment minimum is a MONTHLY figure, so it follows the PF pack in
  // force at the period end ? the pack that governs the month's remittance.
  const pfPack = resolveRulePack<PfPayload>(rulePacks, 'PF', inputs[0]?.period.periodEnd ?? '');
  const minimum = hasContributingMember
    ? pfPack.payload.adminMinWithMembersPaise
    : pfPack.payload.adminMinWithoutMembersPaise;
  const pfAdminTopUpPaise = pfAdminRawPaise < minimum ? ((minimum - pfAdminRawPaise) as Paise) : ZERO;

  // ── Establishment-level LWF minimums ─────────────────────────────────────
  // Madhya Pradesh (₹2,500) and Chhattisgarh (₹1,500) require the EMPLOYER to
  // remit at least that much per establishment per half-year, whatever the
  // per-employee collection came to. The per-employee engine cannot see this —
  // it is a property of the establishment, so it is settled here.
  //
  // ASSUMPTION: one establishment per state per tenant. A tenant running
  // several establishments in one state must compute the run per establishment
  // (the API groups by legal entity + work location) — otherwise the minimum
  // would be under-applied.
  const byState = new Map<string, { asOf: string; month: number; collected: Paise }>();
  for (let index = 0; index < results.length; index++) {
    const snapshot = inputs[index]!.snapshot;
    const collected =
      results[index]!.lines.find((l) => l.code === 'LWF_EMPLOYER')?.amountPaise ?? ZERO;
    const entry = byState.get(snapshot.state) ?? {
      asOf: inputs[index]!.period.periodEnd,
      month: monthOf(inputs[index]!.period.periodEnd),
      collected: ZERO,
    };
    entry.collected = (entry.collected + collected) as Paise;
    byState.set(snapshot.state, entry);
  }

  const lwfEstablishmentMinimums: LwfEstablishmentMinimum[] = [];
  let lwfEmployerMinTopUpPaise = ZERO;
  for (const [state, entry] of byState) {
    const pack = resolveRulePack<LwfPayload>(rulePacks, 'LWF', entry.asOf, state);
    const establishmentMinimum = pack.payload.employerMinPerEstablishmentPaise;
    if (establishmentMinimum === null) continue;
    if (!pack.payload.chargeMonths.includes(entry.month)) continue;
    const shortfall =
      entry.collected < establishmentMinimum
        ? ((establishmentMinimum - entry.collected) as Paise)
        : ZERO;
    lwfEmployerMinTopUpPaise = (lwfEmployerMinTopUpPaise + shortfall) as Paise;
    lwfEstablishmentMinimums.push({
      state,
      packVersion: pack.version,
      minimumPaise: establishmentMinimum,
      collectedPaise: entry.collected,
      shortfallPaise: shortfall,
    });
    if (shortfall > ZERO) {
      warnings.push({
        employeeCode: '',
        scope: state,
        code: 'LWF_ESTABLISHMENT_MINIMUM',
        message:
          `Employer LWF collected ${entry.collected.toString()} paise in ${state}, below the ` +
          `establishment minimum of ${establishmentMinimum.toString()} paise — top up ` +
          `${shortfall.toString()} paise before remitting (pack ${pack.version}).`,
      });
    }
  }

  return {
    results,
    totalGrossPaise: results.reduce((t, r) => (t + r.grossPaise) as Paise, ZERO),
    totalDeductionsPaise: results.reduce((t, r) => (t + r.employeeDeductionsPaise) as Paise, ZERO),
    totalNetPaise: results.reduce((t, r) => (t + r.netPaise) as Paise, ZERO),
    // The employer's cost is what the employer has to REMIT: the per-employee
    // contributions PLUS the establishment-level minimums the establishment
    // owes whatever the per-employee collection came to (the EPF admin charge
    // has a ₹500/₹75 floor per establishment per month, and some states levy
    // a minimum employer LWF). Those top-ups are real money the employer must
    // pay, so they belong in the total — reporting them in a field of their
    // own while the total left them out understated the cost of every run.
    totalEmployerPaise: (results.reduce((t, r) => (t + r.employerContributionsPaise) as Paise, ZERO) +
      pfAdminTopUpPaise +
      lwfEmployerMinTopUpPaise) as Paise,
    pfAdminRawPaise,
    pfAdminTopUpPaise,
    lwfEmployerMinTopUpPaise,
    lwfEstablishmentMinimums,
    blockers,
    warnings,
    // The run hash is the fingerprint of the SET of employees that were
    // processed, not of the order they happened to arrive in: a re-run after a
    // crash must produce the same hash even if the worker assembled the
    // inputs in a different order, or `persistRunOutput` refuses the write as
    // a "retry hash mismatch" for money that is identical. The per-employee
    // hashes are therefore sorted before they are hashed.
    runHash: hashObject(results.map((r) => r.outputHash).slice().sort()),
  };
}
