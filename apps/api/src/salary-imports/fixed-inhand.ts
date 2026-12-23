/**
 * `Fixed Inhand` is a CHECK, never an input (brief O5).
 *
 * On the owner's register `Fixed Inhand` is a column to the LEFT of the
 * `Fixed_Gross` group. Comparing it over the owner's workbooks (aggregate
 * counts only) shows it tracks the FULL-PAYABLE-DAYS net pay (`Net Salary`
 * scaled from `P_Days` to `M_Days`) for most rows — never a salary
 * component, and never an amount that belongs in `monthly`.
 *
 * This module computes what our engine says the net pay at full payable days
 * would be for the mapped fixed components and the employee's own statutory
 * flags, on the company's own effective payroll policy, and reports:
 *   - statedPaise:     what the sheet's `Fixed Inhand` cell said;
 *   - computedNetPaise: engine net at LOP = 0 for those components (before TDS,
 *                       with no incentive / one-time or loan entries, since
 *                       none belong to fixed monthly in-hand);
 *   - differencePaise: statedPaise - computedNetPaise (always exact);
 *   - status:          MATCH (within `tolerancePaise`, default 100 paise = ₹1
 *                      for the sheet's whole-rupee rounding), DIFFERS, or
 *                      UNVERIFIED when the engine could not price this row
 *                      (never guessed and never coerced to 0).
 *
 * Nothing here mutates or returns component amounts.
 */
import {
  VERIFIED_RULE_PACKS,
  computeEmployeePayroll,
  type ComponentDef,
  type EmployeeSnapshot,
  type PayrollPolicy,
} from '@hrms/payroll-engine';

export interface FixedInhandStatutoryInput {
  /** Raw `employees.statutory_flags` jsonb (may be null/undefined). */
  flags: Record<string, unknown> | null | undefined;
  gender: string | null;
  dateOfBirth: string | null;
  stateCode: string | null;
}

export interface FixedInhandCheckResult {
  status: 'MATCH' | 'DIFFERS' | 'UNVERIFIED';
  statedPaise: string;
  computedNetPaise: string | null;
  /** statedPaise minus computedNetPaise; positive means the sheet states MORE. */
  differencePaise: string | null;
  tolerancePaise: string;
  note: string;
}

export const FIXED_INHAND_TOLERANCE_PAISA = '100';

/** Mirrors house DEFAULT_POLICY in payroll.service.ts (override keys replace these). */
const HOUSE_DEFAULT_POLICY: PayrollPolicy = {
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

function ageYearsOn(dob: string | null, onDate: string): number | null {
  if (!dob || !/^\d{4}-\d{2}-\d{2}/.test(dob)) return null;
  const year = Number(dob.slice(0, 4));
  const endYear = Number(onDate.slice(0, 4));
  let age = endYear - year;
  if (`${onDate.slice(5, 10)}` < dob.slice(5, 10)) age -= 1;
  return age >= 0 && age < 120 ? age : null;
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function checkFixedInhand(args: {
  statedPaise: string;
  monthly: Record<string, string>;
  components: ComponentDef[];
  policy: Partial<PayrollPolicy>;
  statutory: FixedInhandStatutoryInput;
  validFrom: string;
  tolerancePaise?: string;
}): FixedInhandCheckResult {
  const tolerance = args.tolerancePaise ?? FIXED_INHAND_TOLERANCE_PAISA;
  const base = {
    statedPaise: args.statedPaise,
    tolerancePaise: tolerance,
  };
  if (!/^\d+$/.test(args.statedPaise)) {
    return {
      ...base,
      status: 'UNVERIFIED',
      computedNetPaise: null,
      differencePaise: null,
      note: 'stated Fixed Inhand is not a non-negative integer paise string',
    };
  }

  const year = Number(args.validFrom.slice(0, 4));
  const month = Number(args.validFrom.slice(5, 7));
  const monthDays = daysInCalendarMonth(year, month);
  const pad = (n: number) => String(n).padStart(2, '0');
  const period = {
    periodStart: `${year}-${pad(month)}-01`,
    periodEnd: `${year}-${pad(month)}-${pad(monthDays)}`,
    financialYear: month >= 4 ? `${year}-${String((year + 1) % 100).padStart(2, '0')}` : `${year - 1}-${pad(year % 100)}`,
  };

  const flags = args.statutory.flags ?? {};
  // Only earnings for the mapped monthly amounts — `Fixed Inhand` itself is
  // never in `monthly` or `components`.
  const monthly = {} as EmployeeSnapshot['monthly'];
  for (const [code, paise] of Object.entries(args.monthly)) {
    if (/^\d+$/.test(paise)) monthly[code] = BigInt(paise) as EmployeeSnapshot['monthly'][string];
  }

  const snapshot: EmployeeSnapshot = {
    employeeId: 'fixed-inhand-check',
    employeeCode: 'CHECK',
    joinDate: period.periodStart,
    exitDate: null,
    state: args.statutory.stateCode ?? 'MH',
    localBody: null,
    structure: {
      code: 'IMPORT_CHECK',
      name: 'Fixed Inhand check',
      components: args.components,
    },
    monthly,
    // Full payable days: every day of the month present, zero LOP.
    attendance: {
      presentDays: monthDays,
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
    pf: {
      applicable: flags.pf !== false,
      wageBasis: flags.pfWageBasis === 'ACTUAL' ? 'ACTUAL' : 'CEILING',
      epsEligible: flags.pfEps !== false,
      vpfRate: typeof flags.pfVpfRate === 'string' ? flags.pfVpfRate : null,
    },
    esi: { applicable: flags.esi === true },
    pt: {
      exempt: flags.ptExempt === true,
      exemptReason: typeof flags.ptExemptReason === 'string' ? flags.ptExemptReason : undefined,
      gender:
        args.statutory.gender === 'MALE' || args.statutory.gender === 'FEMALE' || args.statutory.gender === 'OTHER'
          ? args.statutory.gender
          : 'MALE',
      ageYears: ageYearsOn(args.statutory.dateOfBirth, period.periodEnd) ?? 30,
    },
    lwf: {
      exempt: flags.lwfExempt === true,
      supervisory: flags.lwfSupervisory === true,
    },
    gratuity: {
      eligible: flags.gratuityEligible !== false,
      yearsOfService: typeof flags.yearsOfService === 'string' ? flags.yearsOfService : '0',
    },
    bonus: {
      daysWorkedInYear:
        typeof flags.bonusDaysWorkedInYear === 'number' ? flags.bonusDaysWorkedInYear : null,
    },
    tds: null,
  };

  try {
    const result = computeEmployeePayroll({
      snapshot,
      period,
      policy: { ...HOUSE_DEFAULT_POLICY, ...args.policy },
      rulePacks: VERIFIED_RULE_PACKS,
    });
    const computed = BigInt(String(result.netPaise));
    const stated = BigInt(args.statedPaise);
    const difference = stated - computed;
    const tol = BigInt(tolerance);
    const absDiff = difference < 0n ? -difference : difference;
    return {
      ...base,
      status: absDiff <= tol ? 'MATCH' : 'DIFFERS',
      computedNetPaise: computed.toString(),
      differencePaise: difference.toString(),
      note:
        'Engine net at full payable days (zero LOP), statutory employee deductions from the employee flags, before TDS and excluding incentive/one-time entries.',
    };
  } catch {
    // A check that cannot be computed is reported UNVERIFIED — never zero and
    // never a guessed figure, and it never blocks a salary version.
    return {
      ...base,
      status: 'UNVERIFIED',
      computedNetPaise: null,
      differencePaise: null,
      note: 'The engine could not compute a full-payable-days net for this row; reported as unverified, never guessed.',
    };
  }
}
