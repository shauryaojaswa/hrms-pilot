/**
 * The golden document — a READABLE snapshot of what the payroll engine
 * computed for one scenario.
 *
 * WHY A DOCUMENT AND NOT A HASH: a golden nobody can read is a rubber stamp.
 * Every amount in the document is written twice: once as an integer number of
 * PAISE (the engine's own unit — money is bigint paise end to end) and once
 * as the formatted rupee a human reads. A reviewer looking at a diff sees
 * "₹2,880.00 → ₹2,880.01", not an opaque digest.
 *
 * If an amount ever needed a float to be written down, `money()` throws. It
 * does not round, and it does not write a lossy number — a golden value that
 * cannot be represented exactly is a defect to report, not to paper over.
 */
import { formatINR, type Paise } from '@hrms/money';
import type { PayrollLine, PayrollResult, RunResult } from '@hrms/payroll-engine';

/** An amount: integer paise (the truth) plus the same amount in rupees (the reading). */
export interface Money {
  /** Integer paise. A JSON number so a human can add it up. */
  paise: number;
  /** The same amount formatted as rupees, e.g. "₹2,880.00". */
  rupee: string;
}

/**
 * Money as the golden writes it. Refuses anything that could not be written
 * exactly: a float here would be a silent precision loss in the one file the
 * whole suite trusts.
 */
export function money(value: Paise): Money {
  if (typeof value !== 'bigint') {
    throw new Error(`Golden money must be bigint paise, got ${typeof value}`);
  }
  const asNumber = Number(value);
  if (!Number.isSafeInteger(asNumber)) {
    throw new Error(
      `Golden amount ${value.toString()} paise is outside the safe-integer range — ` +
        'writing it as JSON would need a float. Report this; do not round it.',
    );
  }
  return { paise: asNumber, rupee: formatINR(value) };
}

export interface GoldenLine {
  /** The line code the engine emitted (BASIC, PF_EMPLOYEE, OVERTIME, …). */
  code: string;
  name: string;
  kind: PayrollLine['kind'];
  amount: Money;
  /** Quantity, when the engine set one (overtime hours). */
  quantity: string | null;
  /** Rate, when the engine set one (the overtime hourly rate). */
  rate: Money | null;
  /** The engine rule that produced the line — the audit trail's short form. */
  rule: string;
  /** The formula the engine applied, when it had one. */
  formula: string | null;
}

export interface GoldenEmployee {
  employeeId: string;
  employeeCode: string;
  engineVersion: string;
  /** Fingerprint of everything that went IN (snapshot + policy + rule-packs). */
  inputHash: string;
  /** Fingerprint of the money that came OUT. Covers line order too. */
  outputHash: string;
  periodMath: {
    payableDays: string;
    lopDays: string;
    factor: string;
  };
  wages: {
    /** s.2(88) CoSS wages — the base for PF, ESI, bonus and gratuity. */
    statutory: Money;
    /** Wages for the equal-pay / payment-of-wages limb (second proviso). */
    payment: Money;
    /** The 50% add-back, when the excluded pool exceeded half of remuneration. */
    addBack: Money;
    /** What the loss of pay COST the employee (informational, never deducted twice). */
    lopImpact: Money;
  };
  lines: GoldenLine[];
  totals: {
    gross: Money;
    employeeDeductions: Money;
    net: Money;
    employerContributions: Money;
  };
  rulePackVersions: Record<string, string>;
  exceptions: { code: string; severity: string; message: string }[];
}

export interface GoldenArrears {
  /** The period whose locked run was recomputed. */
  sourcePeriod: { periodStart: string; periodEnd: string; financialYear: string };
  /** What was paid, what was due, and the difference — per line. */
  deltas: {
    code: string;
    name: string;
    kind: string;
    before: Money;
    after: Money;
    delta: Money;
  }[];
  /** recomputed net − locked net. */
  netDelta: Money;
  /** The one-time entries the current run actually carried. */
  entries: { code: string; name: string; kind: string; amount: Money }[];
}

export interface GoldenRun {
  /** The employees, in the order the run processed them. */
  employeeOrder: string[];
  totals: {
    gross: Money;
    employeeDeductions: Money;
    net: Money;
    employerContributions: Money;
  };
  pfAdmin: { raw: Money; topUp: Money };
  lwf: {
    employerMinTopUp: Money;
    establishmentMinimums: {
      state: string;
      packVersion: string;
      minimum: Money;
      collected: Money;
      shortfall: Money;
    }[];
  };
  /** Fingerprint of the SET of employees processed (order-independent). */
  runHash: string;
  blockers: { employeeCode: string; scope: string | null; code: string; message: string }[];
  warnings: { employeeCode: string; scope: string | null; code: string; message: string }[];
}

export interface GoldenDocument {
  scenario: string;
  title: string;
  /** Which engine path this scenario pins — the reviewer's index. */
  covers: string[];
  engineVersion: string;
  period: { periodStart: string; periodEnd: string; financialYear: string };
  employees: GoldenEmployee[];
  run: GoldenRun | null;
  arrears: GoldenArrears | null;
}

// ───────────────────────── builders ─────────────────────────

export function goldenLine(line: PayrollLine): GoldenLine {
  return {
    code: line.code,
    name: line.name,
    kind: line.kind,
    amount: money(line.amountPaise),
    quantity: line.quantity ?? null,
    rate: line.rate === undefined ? null : money(line.rate),
    rule: line.trace.rule,
    formula: line.trace.formula ?? null,
  };
}

export function goldenEmployee(result: PayrollResult): GoldenEmployee {
  return {
    employeeId: result.employeeId,
    employeeCode: result.employeeCode,
    engineVersion: result.engineVersion,
    inputHash: result.inputHash,
    outputHash: result.outputHash,
    periodMath: {
      payableDays: result.payableDays,
      lopDays: result.lopDays,
      factor: result.factor,
    },
    wages: {
      statutory: money(result.statutoryWagesPaise),
      payment: money(result.paymentWagesPaise),
      addBack: money(result.wageAddBackPaise),
      lopImpact: money(result.lopImpactPaise),
    },
    lines: result.lines.map(goldenLine),
    totals: {
      gross: money(result.grossPaise),
      employeeDeductions: money(result.employeeDeductionsPaise),
      net: money(result.netPaise),
      employerContributions: money(result.employerContributionsPaise),
    },
    rulePackVersions: { ...result.rulePackVersions },
    exceptions: result.exceptions.map((e) => ({
      code: e.code,
      severity: e.severity,
      message: e.message,
    })),
  };
}

export function goldenRun(run: RunResult): GoldenRun {
  return {
    employeeOrder: run.results.map((r) => r.employeeCode),
    totals: {
      gross: money(run.totalGrossPaise),
      employeeDeductions: money(run.totalDeductionsPaise),
      net: money(run.totalNetPaise),
      employerContributions: money(run.totalEmployerPaise),
    },
    pfAdmin: { raw: money(run.pfAdminRawPaise), topUp: money(run.pfAdminTopUpPaise) },
    lwf: {
      employerMinTopUp: money(run.lwfEmployerMinTopUpPaise),
      establishmentMinimums: run.lwfEstablishmentMinimums.map((m) => ({
        state: m.state,
        packVersion: m.packVersion,
        minimum: money(m.minimumPaise),
        collected: money(m.collectedPaise),
        shortfall: money(m.shortfallPaise),
      })),
    },
    runHash: run.runHash,
    blockers: run.blockers.map((b) => ({
      employeeCode: b.employeeCode,
      scope: b.scope ?? null,
      code: b.code,
      message: b.message,
    })),
    warnings: run.warnings.map((w) => ({
      employeeCode: w.employeeCode,
      scope: w.scope ?? null,
      code: w.code,
      message: w.message,
    })),
  };
}

/** The JSON text of a golden. Stable key order, two-space indent, trailing newline. */
export function serialiseGolden(document: GoldenDocument): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}
