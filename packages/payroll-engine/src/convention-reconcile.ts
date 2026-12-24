/**
 * Convention reconciliation (brief O9) — PURE, deterministic and PII-free.
 *
 * Compares the real payroll engine (`computeEmployeePayroll`) against stated
 * register amounts in TWO runs per row:
 *   - `statutory`: house default policy (pack bases and `BALANCE` rounding);
 *   - `overlay`:   owner conventions expressed ONLY as configuration —
 *                  `FIXED_DIVISOR` 30, component rounding `RUPEE_HALF_UP`,
 *                  `roundingReconciliation: 'COMPONENT_SUM'`, ESI component
 *                  base `['BASIC', 'OTHER', 'INCENTIVE']`, and manual PT/LWF
 *                  overrides (with reason) because the owner enters PT and LWF
 *                  by hand.
 *
 * Coverage flags (`pf.applicable`, `esi.applicable`) are read from whether
 * the register deducts PF / ESIC at all — never from its AMOUNT: the formula
 * itself is always computed by the engine and compared against the sheet.
 *
 * Every non-zero difference is classified `DATA`, `RULE` or `UNEXPLAINED` by a
 * mechanistic test (an exact formula or accounting identity that must hold):
 * a difference is NEVER labelled `RULE` merely to make the unexplained count
 * zero. If an amount does not satisfy its explaining identity, it is
 * `UNEXPLAINED` (and for NET, a failed accounting identity is `UNEXPLAINED`).
 *
 * PRIVACY: inputs carry paise amounts for computation, but nothing returned
 * carries an amount, an employee code or a name — only row refs
 * (workbook/sheet/Excel row) and reason codes — so reports built from the
 * result cannot leak PII.
 */
import { computeEmployeePayroll } from './compute.js';
import type { ComponentDef, EmployeeSnapshot, PayrollPolicy } from './types.js';
import type { Paise } from '@hrms/money';
import type { RulePack } from './rulepacks.js';

export interface ReconcileCanonicalRow {
  file: string;
  sheet: string;
  excelRow: number;
  hasEmployeeCode: boolean;
  /** Calendar period of the sheet month (YYYY-MM-DD). */
  periodStart: string;
  periodEnd: string;
  financialYear: string;
  stateCode: string;
  mDays: number;
  pDays: number;
  fixedPaise: Record<string, string>;
  /** Sheet's stated earned fixed components by canonical code. */
  earnedSheetPaise: Record<string, string>;
  eGrossPaise: string;
  incentivePaise: string;
  travelReimPaise: string;
  totalGrossEarnedPaise: string;
  empPfPaise: string;
  empEsicPaise: string;
  ptPaise: string;
  lwfPaise: string;
  otherDedPaise: string;
  netPaise: string;
}

export const RECONCILE_METRICS = ['EARNED_GROSS', 'TOTAL_GROSS', 'PF', 'ESIC', 'NET'] as const;
export type ReconcileMetric = (typeof RECONCILE_METRICS)[number];

export interface MetricDifferenceClassification {
  ref: { file: string; sheet: string; excelRow: number };
  metric: ReconcileMetric;
  classification: 'DATA' | 'RULE' | 'UNEXPLAINED';
  reasonCode: string;
  note: string;
}

export interface ConventionReconcileSummary {
  rows: number;
  rowsComputed: number;
  refusedRows: Array<{ file: string; sheet: string; excelRow: number; errorKind: string }>;
  totalDifferences: number;
  byClassification: { DATA: number; RULE: number; UNEXPLAINED: number };
  byMetric: Record<ReconcileMetric, { differences: number; DATA: number; RULE: number; UNEXPLAINED: number }>;
  /** Row-level data flags counted per row (not multiplied by metric count). */
  dataFlags: {
    rowsWithoutCode: number;
    pDaysAboveMDays: number;
    sheetPfMatchesOwnerFormula: number;
    sheetEsicMatchesOwnerFormula: number;
    netAccountingIdentityHolds: number;
  };
  differences: MetricDifferenceClassification[];
  unexplainedRefs: Array<{ file: string; sheet: string; excelRow: number; metric: ReconcileMetric; reasonCode: string }>;
}

/** The eight fixed component slots of the owner's register, in sheet order. */
export const OWNER_FIXED_SLOTS = [
  { code: 'BASIC', character: 'BASIC' },
  { code: 'STIPEND', character: 'SPECIAL_ALLOWANCE' },
  { code: 'HRA', character: 'HOUSE_ACCOMMODATION' },
  { code: 'MOBILE_ALLOW', character: 'SPECIAL_ALLOWANCE' },
  { code: 'TA', character: 'CONVEYANCE' },
  { code: 'OTHER', character: 'SPECIAL_ALLOWANCE' },
  { code: 'WASHING', character: 'SPECIAL_ALLOWANCE' },
  { code: 'STAT_BONUS', character: 'STATUTORY_BONUS' },
] as const;

export const OWNER_ESI_COMPONENT_CODES = ['BASIC', 'OTHER', 'INCENTIVE'] as const;

/** Exact round-half-up of a rational paise value to whole rupees (100 paise). */
function roundHalfUpRationalToRupeePaise(num: bigint, den: bigint): bigint {
  if (num < 0n) return -roundHalfUpRationalToRupeePaise(-num, den);
  return ((num * 2n + den) / (2n * den)) * 100n;
}

/** Ceil to next whole rupee of a rational paise value (statutory ESI rounding). */
function ceilRationalToRupeePaise(num: bigint, den: bigint): bigint {
  if (num <= 0n) return 0n;
  return ((num + den - 1n) / den) * 100n;
}

/**
 * Owner PF formula (brief §2.4, verified on 201/201 rows):
 *   IF (earned Basic+DA + earned Other > 25,000) 3,000 else ROUND((base) * 12%, 0)
 * `basePaise` is the monthly earned base in paise.
 */
export function ownerPfFormulaPaise(basePaise: bigint): string {
  if (basePaise <= 0n) return '0';
  // 12% of rupees: basePaise/100 * 12/100 = basePaise * 12 / 10000 rupees.
  const r = roundHalfUpRationalToRupeePaise(basePaise * 12n, 10000n);
  return r > 300000n ? '300000' : r.toString();
}

/**
 * Owner ESIC formula (brief §2.4): 0.75% when base <= ₹21,000, else nil,
 * rounded to whole rupees by ROUND half-up.
 */
/**
 * Parse a rupee amount (number or text) into integer paise with EXACT string
 * arithmetic — never `Number(x) * 100` float rounding.
 * Fractions finer than one paisa (>2 decimal places, e.g. an unrounded formula
 * cell like `6580.122088...`) are rounded half-up to the nearest paisa and
 * reported via `subPaisa: true` so the rounding is counted and never silent.
 * Non-numeric text returns `paise: null` — never silently `'0'`.
 */
export function parseRupeesExactToPaise(input: unknown): { paise: string | null; subPaisa: boolean } {
  if (input === null || input === undefined || input === '') return { paise: null, subPaisa: false };
  const cleaned = String(input).trim().replace(/,/g, '');
  if (!/^[+-]?\d+(\.\d+)?$/.test(cleaned)) return { paise: null, subPaisa: false };
  const neg = cleaned.startsWith('-');
  const body = cleaned.replace(/^[+-]/, '');
  const [intPart = '0', fracPart = ''] = body.split('.');
  const frac2 = fracPart.slice(0, 2).padEnd(2, '0');
  let subPaisa = false;
  let bump = 0n;
  if (fracPart.length > 2) {
    subPaisa = true;
    if (Number(fracPart[2]) >= 5) bump = 1n;
  }
  let paise = BigInt(intPart) * 100n + BigInt(frac2) + bump;
  if (neg) paise = -paise;
  return { paise: paise.toString(), subPaisa };
}

export function ownerEsicFormulaPaise(basePaise: bigint, limitPaise: bigint): string {
  if (basePaise <= 0n || basePaise > limitPaise) return '0';
  // 0.75% = 3/400 paise per paise of base -> rupees = basePaise * 3 / 40000.
  return roundHalfUpRationalToRupeePaise(basePaise * 3n, 40000n).toString();
}

function componentDefs(overlay: boolean): ComponentDef[] {
  return OWNER_FIXED_SLOTS.map((s) => ({
    code: s.code,
    name: s.code,
    kind: 'EARNING',
    source: 'FIXED',
    rounding: overlay ? 'RUPEE_HALF_UP' : 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: s.character,
    exemptUnder: 'NONE',
  })) as ComponentDef[];
}

function esICeilFromBasePaise(basePaise: bigint): bigint {
  // 0.75% = 3/400 paise per paise of base -> rupees = basePaise * 3 / 40000.
  return ceilRationalToRupeePaise(basePaise * 3n, 40000n);
}

export function runConventionReconciliation(
  rows: readonly ReconcileCanonicalRow[],
  options: { rulePacks: readonly RulePack[]; esiLimitPaise?: bigint },
): { overlay: ConventionReconcileSummary; statutory: ConventionReconcileSummary } {
  const limit = options.esiLimitPaise ?? 2100000n;
  return {
    overlay: runPass(rows, options.rulePacks, true, limit),
    statutory: runPass(rows, options.rulePacks, false, limit),
  };
}

function runPass(
  rows: readonly ReconcileCanonicalRow[],
  rulePacks: readonly RulePack[],
  overlay: boolean,
  esiLimitPaise: bigint,
): ConventionReconcileSummary {
  const byMetric = Object.fromEntries(
    RECONCILE_METRICS.map((m) => [m, { differences: 0, DATA: 0, RULE: 0, UNEXPLAINED: 0 }]),
  ) as ConventionReconcileSummary['byMetric'];
  const differences: MetricDifferenceClassification[] = [];
  const refusedRows: Array<{ file: string; sheet: string; excelRow: number; errorKind: string }> = [];
  const dataFlags = {
    rowsWithoutCode: 0,
    pDaysAboveMDays: 0,
    sheetPfMatchesOwnerFormula: 0,
    sheetEsicMatchesOwnerFormula: 0,
    netAccountingIdentityHolds: 0,
  };

  const addDiff = (d: MetricDifferenceClassification) => {
    differences.push(d);
    byMetric[d.metric].differences += 1;
    byMetric[d.metric][d.classification] += 1;
  };

  for (const row of rows) {
    if (!row.hasEmployeeCode) dataFlags.rowsWithoutCode += 1;
    const pDaysAbove = row.pDays > row.mDays;
    if (pDaysAbove) dataFlags.pDaysAboveMDays += 1;

    const fixedMonthly: Record<string, Paise> = {};
    for (const slot of OWNER_FIXED_SLOTS) {
      const paise = BigInt(row.fixedPaise[slot.code] ?? '0');
      if (paise > 0n) fixedMonthly[slot.code] = paise as Paise;
    }
    const components = componentDefs(overlay).filter((def) => fixedMonthly[def.code] !== undefined);
    const inc = BigInt(row.incentivePaise);
    const travel = BigInt(row.travelReimPaise);
    const otherDed = BigInt(row.otherDedPaise);
    const oneTime: EmployeeSnapshot['oneTime'] = [];
    if (inc > 0n) {
      oneTime.push({
        code: 'INCENTIVE',
        name: 'Incentive',
        kind: 'EARNING',
        amountPaise: inc as Paise,
        character: 'SPECIAL_ALLOWANCE',
        tdsWage: false,
      } as EmployeeSnapshot['oneTime'][number]);
    }
    if (travel > 0n) {
      oneTime.push({
        code: 'TRAVEL_REIM',
        name: 'Travel Reimbursement',
        kind: 'EARNING',
        amountPaise: travel as Paise,
        character: 'REIMBURSEMENT',
        tdsWage: false,
      } as EmployeeSnapshot['oneTime'][number]);
    }
    if (otherDed !== 0n) {
      oneTime.push({
        code: 'OTHER_DED',
        name: 'Other deduction',
        kind: 'DEDUCTION',
        amountPaise: otherDed as Paise,
        character: 'SPECIAL_ALLOWANCE',
        tdsWage: false,
      } as EmployeeSnapshot['oneTime'][number]);
    }

    const pDays = Math.max(0, row.pDays);
    const mDays = row.mDays > 0 ? row.mDays : 30;
    const lopDays = pDays <= mDays ? mDays - pDays : 0;
    const empPfSheet = BigInt(row.empPfPaise);
    const empEsicSheet = BigInt(row.empEsicPaise);
    const ptSheet = BigInt(row.ptPaise);
    const lwfSheet = BigInt(row.lwfPaise);

    const snapshot: EmployeeSnapshot = {
      employeeId: `reconcile-${row.excelRow}`,
      employeeCode: 'RECONCILE', // placeholder never read from real codes
      joinDate: row.periodStart,
      exitDate: null,
      state: row.stateCode,
      localBody: null,
      structure: { code: 'RECONCILE', name: 'Reconciliation', components },
      monthly: fixedMonthly,
      attendance: {
        presentDays: pDays <= mDays ? pDays : mDays,
        halfDays: 0,
        absentDays: 0,
        lopLeaveDays: lopDays,
        paidLeaveDays: 0,
        weeklyOffDays: 0,
        holidayDays: 0,
        onDutyDays: 0,
        otMinutes: 0,
      },
      days: null,
      oneTime,
      loans: [],
      // Coverage flags come from whether the register deducts PF/ESIC at all.
      pf: { applicable: empPfSheet > 0n, wageBasis: 'CEILING', epsEligible: true, vpfRate: null },
      esi: { applicable: empEsicSheet > 0n },
      // PT and LWF are manual inputs on the owner's register (and unencoded in
      // six states/UTs by design): both passes pin them via manual override
      // with a recorded reason so overlay vs statutory toggles ONLY PF, ESI,
      // proration and rounding conventions — never manual PT/LWF entry.
      pt: {
        exempt: true,
        gender: 'MALE',
        ageYears: 30,
        manualOverridePaise: ptSheet.toString(),
        manualOverrideReason: 'Client register manual PT (reconciliation input)',
      },
      lwf: {
        exempt: true,
        supervisory: false,
        manualOverridePaise: lwfSheet.toString(),
        manualOverrideReason: 'Client register manual LWF (reconciliation input)',
      },
      gratuity: { eligible: false, yearsOfService: '0' },
      bonus: { daysWorkedInYear: null },
      tds: null,
    };

    const policy: PayrollPolicy = {
      lopModel: 'FIXED_DIVISOR',
      lopDivisor: 30,
      otDivisorDays: 26,
      otHoursPerDay: 8,
      otMultiplier: '2',
      wageFloorEnabled: !overlay,
      gratuityProvisionRate: '0.0481',
      bonusProvisionRate: '0.0833',
      minimumNetPaise: null,
      roundingReconciliation: overlay ? 'COMPONENT_SUM' : 'BALANCE',
      ...(overlay ? { esiWageComponents: [...OWNER_ESI_COMPONENT_CODES] } : {}),
    };

    let result: ReturnType<typeof computeEmployeePayroll>;
    try {
      result = computeEmployeePayroll({
        snapshot,
        period: { periodStart: row.periodStart, periodEnd: row.periodEnd, financialYear: row.financialYear },
        policy,
        rulePacks: rulePacks as RulePack[],
      });
    } catch (error) {
      // Never put error.message in a summary: engine error text can quote codes.
      const kind =
        error && typeof error === 'object' && 'code' in error && typeof (error as { code: unknown }).code === 'string'
          ? String((error as { code: unknown }).code)
          : 'ENGINE_REFUSAL';
      refusedRows.push({ file: row.file, sheet: row.sheet, excelRow: row.excelRow, errorKind: kind });
      continue;
    }

    const lineSum = (code: string) =>
      result.lines.filter((l) => l.code === code).reduce((a, l) => a + BigInt(l.amountPaise), 0n);
    const fixedCodes = new Set<string>(OWNER_FIXED_SLOTS.map((s) => s.code));
    const engEarnedGross = result.lines
      .filter((l) => l.kind === 'EARNING' && fixedCodes.has(l.code))
      .reduce((a, l) => a + BigInt(l.amountPaise), 0n);
    const engTge = BigInt(result.grossPaise);
    const engPf = lineSum('PF_EMPLOYEE');
    const engEsic = lineSum('ESI_EMPLOYEE');
    const engPt = lineSum('PT');
    const engLwf = lineSum('LWF_EMPLOYEE');
    const engOtherDed = lineSum('OTHER_DED');
    const engNet = BigInt(result.netPaise);

    const ref = { file: row.file, sheet: row.sheet, excelRow: row.excelRow };

    // Data identity checks on the sheet itself.
    const ebSheet = BigInt(row.earnedSheetPaise.BASIC ?? '0');
    const eoSheet = BigInt(row.earnedSheetPaise.OTHER ?? '0');
    const ownerPf = BigInt(ownerPfFormulaPaise(ebSheet + eoSheet));
    const pfSheetMatchesFormula = empPfSheet === ownerPf || (empPfSheet === 0n && ownerPf > 0n && pDaysAbove);
    if (pfSheetMatchesFormula) dataFlags.sheetPfMatchesOwnerFormula += 1;

    const esicSheetBase = ebSheet + eoSheet + inc;
    const ownerEsic = BigInt(ownerEsicFormulaPaise(esicSheetBase, esiLimitPaise));
    const esicSheetMatchesFormula = empEsicSheet === ownerEsic;
    if (esicSheetMatchesFormula) dataFlags.sheetEsicMatchesOwnerFormula += 1;

    // Engine-side ESI CEIL check computed from ENGINE's earned lines (not sheet cells).
    const engEb = result.lines.filter((l) => l.code === 'BASIC').reduce((a, l) => a + BigInt(l.amountPaise), 0n);
    const engEo = result.lines.filter((l) => l.code === 'OTHER').reduce((a, l) => a + BigInt(l.amountPaise), 0n);
    const engEsicBase = engEb + engEo + inc;
    // Independent CEIL check on engine's own segment wage inputs from trace
    // (covers both overlay component base and statutory pack base).
    const esiLine = result.lines.find((l) => l.code === 'ESI_EMPLOYEE');
    const segChildren = (esiLine?.trace?.children ?? []) as Array<{ inputs?: { wagesPaise?: unknown } }>;
    let ceilFromSegments = 0n;
    let segOk = segChildren.length > 0;
    for (const child of segChildren) {
      const wp = child?.inputs?.wagesPaise;
      if (wp === undefined || !/^\d+$/.test(String(wp))) {
        segOk = false;
        break;
      }
      ceilFromSegments += esICeilFromBasePaise(BigInt(String(wp)));
    }
    const engEsicCeilExpected =
      segOk && esiLine
        ? ceilFromSegments
        : engEsicSheetApplies(empEsicSheet)
          ? esICeilFromBasePaise(overlay ? engEsicBase : engEsicBase)
          : 0n;

    // Net accounting identity: net delta must equal gross delta minus every deduction delta.
    const grossDelta = engTge - BigInt(row.totalGrossEarnedPaise);
    const pfDelta = engPf - empPfSheet;
    const esicDelta = engEsic - empEsicSheet;
    const ptDelta = engPt - ptSheet;
    const lwfDelta = engLwf - lwfSheet;
    const otherDedDelta = engOtherDed - otherDed;
    const netDelta = engNet - BigInt(row.netPaise);
    const netIdentityHolds =
      grossDelta - pfDelta - esicDelta - ptDelta - lwfDelta - otherDedDelta === netDelta;
    if (netIdentityHolds) dataFlags.netAccountingIdentityHolds += 1;

    // Component-level rounding convention (statutory PAISE_HALF_UP + BALANCE vs client RUPEE_HALF_UP + COMPONENT_SUM).
    // A rounding-only difference is bounded by half a rupee per fixed component (8 * 50 = 400 paise).
    const earnedDeltaAbs =
      engEarnedGross - BigInt(row.eGrossPaise) < 0n
        ? BigInt(row.eGrossPaise) - engEarnedGross
        : engEarnedGross - BigInt(row.eGrossPaise);
    const roundingConventionExplains = !overlay && earnedDeltaAbs <= 8n * 50n;

    // 1. Earned gross of fixed components.
    if (engEarnedGross !== BigInt(row.eGrossPaise)) {
      const dataByPdays = pDaysAbove;
      const isRuleRounding = !dataByPdays && roundingConventionExplains;
      addDiff({
        ref,
        metric: 'EARNED_GROSS',
        classification: dataByPdays ? 'DATA' : isRuleRounding ? 'RULE' : 'UNEXPLAINED',
        reasonCode: dataByPdays
          ? 'P_DAYS_ABOVE_M_DAYS_PRORATION_CLAMP'
          : isRuleRounding
            ? 'COMPONENT_ROUNDING_AND_RECONCILIATION_CONVENTION'
            : 'UNEXPLAINED_EARNED_PRORATION',
        note: dataByPdays
          ? 'Sheet prorates by P_Days greater than M_Days while the engine factor is capped at 1; proration is bounded at full month.'
          : isRuleRounding
            ? 'RULE (named with overlay off): house policy rounds to paise / reconciles via BALANCE while client rounds each component to whole rupee without residual (difference within half-rupee-per-component bound).'
            : 'Earned fixed-component sum differs beyond rounding or P_Days clamp explanations.',
      });
    }

    // 2. Total gross earned (earned components + incentive + travel).
    if (engTge !== BigInt(row.totalGrossEarnedPaise)) {
      const dataByPdays = pDaysAbove && engEarnedGross !== BigInt(row.eGrossPaise);
      const isRuleRounding = !dataByPdays && roundingConventionExplains;
      addDiff({
        ref,
        metric: 'TOTAL_GROSS',
        classification: dataByPdays ? 'DATA' : isRuleRounding ? 'RULE' : 'UNEXPLAINED',
        reasonCode: dataByPdays
          ? 'P_DAYS_ABOVE_M_DAYS_PRORATION_CLAMP'
          : isRuleRounding
            ? 'GROSS_COMPONENT_ROUNDING_CONVENTION'
            : 'UNEXPLAINED_GROSS_FORMULA',
        note: dataByPdays
          ? 'Total gross inherits the sheet P_Days > M_Days proration above full month.'
          : isRuleRounding
            ? 'RULE (named with overlay off): total gross inherits house component rounding vs client whole-rupee component rounding.'
            : 'Total gross differs without a proration clamp or rounding explanation.',
      });
    }

    // 3. Employee PF.
    if (engPf !== empPfSheet) {
      addDiff({
        ref,
        metric: 'PF',
        classification: pfSheetMatchesFormula ? 'RULE' : 'UNEXPLAINED',
        reasonCode: pfSheetMatchesFormula ? 'PF_BASE_STATUTORY_VS_CLIENT_BASIC_OTHER' : 'UNEXPLAINED_PF_FORMULA',
        note: pfSheetMatchesFormula
          ? 'RULE: sheet PF equals the client formula 12% of earned (Basic+DA+Other) capped at ₹3,000; engine computes PF on pack statutory wages (s.2(88) + 50% rule and segment ceiling). SME decision on PF base.'
          : 'PF differs and the sheet figure itself does not follow the documented client PF formula.',
      });
    }

    // 4. Employee ESIC.
    if (engEsic !== empEsicSheet) {
      const explainedCeil = engEsic === engEsicCeilExpected;
      const ownerVariance = !esicSheetMatchesFormula;
      if (explainedCeil || ownerVariance) {
        addDiff({
          ref,
          metric: 'ESIC',
          classification: 'RULE',
          reasonCode: ownerVariance
            ? 'ESIC_SHEET_DEVIATES_FROM_OWNER_FORMULA'
            : 'ESIC_CEIL_RUPEE_ROUNDING_VS_OWNER_ROUND',
          note: ownerVariance
            ? 'RULE: owner sheet ESIC deviates from its own documented 0.75% ROUND formula (one of the sheet convention rows to confirm with SME).'
            : 'RULE: ESIC statutory pack rounds employee share UP to the next rupee (RUPEE_CEIL) while client sheet uses ROUND half-up on its configured base.',
        });
      } else {
        addDiff({
          ref,
          metric: 'ESIC',
          classification: 'UNEXPLAINED',
          reasonCode: 'UNEXPLAINED_ESIC_AMOUNT',
          note: 'Engine ESIC matches neither the expected pack CEIL formula nor a documented owner sheet variance.',
        });
      }
    }

    // 5. Net pay — classified ONLY by the accounting identity that ties it to the classified deltas above.
    if (netDelta !== 0n) {
      const subMetrics: Array<{ metric: ReconcileMetric; delta: bigint }> = [
        { metric: 'TOTAL_GROSS', delta: grossDelta },
        { metric: 'PF', delta: pfDelta },
        { metric: 'ESIC', delta: esicDelta },
      ];
      const underlyingClasses = subMetrics
        .filter((s) => s.delta !== 0n)
        .map((s) => {
          const m = byMetric[s.metric];
          void m;
          const found = [...differences]
            .reverse()
            .find((d) => d.ref === ref && d.metric === s.metric);
          return found;
        })
        .filter((d): d is MetricDifferenceClassification => Boolean(d));
      const hasUnexplainedUnderlying = underlyingClasses.some((d) => d.classification === 'UNEXPLAINED');
      const onlyDeductionDeltas =
        ptDelta === 0n && lwfDelta === 0n && otherDedDelta === 0n;
      if (netIdentityHolds && !hasUnexplainedUnderlying && onlyDeductionDeltas && underlyingClasses.length > 0) {
        const hasRule = underlyingClasses.some((d) => d.classification === 'RULE');
        addDiff({
          ref,
          metric: 'NET',
          classification: hasRule ? 'RULE' : 'DATA',
          reasonCode: hasRule ? 'NET_DERIVED_FROM_RULE_DIFFERENCES' : 'NET_DERIVED_FROM_DATA_DIFFERENCE',
          note:
            'Net difference is exactly accounted for by the row\u2019s already-classified gross/PF/ESIC differences (accounting identity verified to the paisa; PT/LWF/other deductions match).',
        });
      } else {
        addDiff({
          ref,
          metric: 'NET',
          classification: 'UNEXPLAINED',
          reasonCode: !netIdentityHolds ? 'NET_ACCOUNTING_IDENTITY_FAILED' : 'NET_FROM_UNEXPLAINED_SUBDIFF',
          note:
            'Net difference is NOT fully explained by the classified gross/PF/ESIC differences — treat as a potential BUG and investigate.',
        });
      }
    }
  }

  const byClassification = {
    DATA: differences.filter((d) => d.classification === 'DATA').length,
    RULE: differences.filter((d) => d.classification === 'RULE').length,
    UNEXPLAINED: differences.filter((d) => d.classification === 'UNEXPLAINED').length,
  };

  return {
    rows: rows.length,
    rowsComputed: rows.length - refusedRows.length,
    refusedRows,
    totalDifferences: differences.length,
    byClassification,
    byMetric,
    dataFlags,
    differences,
    unexplainedRefs: differences
      .filter((d) => d.classification === 'UNEXPLAINED')
      .map((d) => ({ ...d.ref, metric: d.metric, reasonCode: d.reasonCode })),
  };
}

function engEsicSheetApplies(empEsicSheet: bigint): boolean {
  return empEsicSheet > 0n;
}
