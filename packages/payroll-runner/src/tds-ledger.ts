/**
 * WHERE THE TDS LEDGER GETS ITS ROWS, AND WHERE PRIOR-MONTH YTD COMES FROM.
 *
 * Before this module `tds_ledger` had a reader (the Form 16 / Form 130
 * certificate) and no writer: the certificate fell back to the payroll-run TDS
 * lines and said so, and the payroll assembler hard-coded `ytdTaxablePaise`,
 * `ytdTdsPaise` and `ytdPtPaise` to zero on every run.
 *
 * Two consequences followed, and both were real:
 *
 *   * the ledger - the record of what was deducted, period by period - stayed
 *     empty; and
 *   * every month's TDS was computed as if no earlier month of the year had
 *     existed: `alreadyDeducted` was always zero and the annual projection
 *     never included the salary already taxed, so the monthly instalment rose
 *     every month as `remaining` shrank.
 *
 * WHAT IS WRITTEN
 *
 * `persistRunOutput` (the API's sync path) and the worker's chunk writer both
 * call `writeTdsLedgerForResult` inside the SAME transaction that writes the
 * run's lines and statements. For every employee whose run computed TDS (the
 * engine emitted a `TDS.monthly.*` line) one row is appended:
 *
 *   fy               the financial year of the PERIOD START (April-March),
 *                    the same rule the TDS export and Form 16 use;
 *   taxable_paisa    the annual projected taxable income of this run's TDS
 *                    line (`trace.inputs.taxableIncomePaise`) - the figure the
 *                    certificate reads;
 *   tax_paisa        the TDS this run deducted (the TDS line's amount);
 *   ytd_tax_paisa    this employer's cumulative TDS through this period
 *                    (prior ledger YTD + this month's TDS);
 *   detail           what a later month needs to carry forward:
 *                    `monthlyTaxablePaise` (this month's taxable salary AFTER
 *                    monthly exemptions), `ptPaise` (this month's professional
 *                    tax), and the YTD inputs this month was computed with.
 *
 * The row is immutable (the table is append-only by trigger). A re-run of the
 * same period is a NEW payroll run and appends its own row; a retry of the
 * SAME run is stopped by the unique index on (tenant_id, run_id, employee_id)
 * and `ON CONFLICT DO NOTHING`.
 *
 * WHAT IS READ
 *
 * `readPriorTdsYtd` sums the earlier periods of the same financial year for
 * an employee. It applies the same rule as the certificate: one figure per
 * period (the latest run for a period wins) and a VOIDED or SUPERSEDED run
 * contributes nothing. It reads `detail.monthlyTaxablePaise` - NOT
 * `taxable_paisa`, which is an annual projection and would overstate a single
 * month by roughly twelve times. A row without that detail (only possible for
 * a hand-seeded row) contributes zero taxable salary rather than a wrong one.
 */
import type pg from 'pg';
import { Decimal, fromDecimal, RoundingMode } from '@hrms/money';
import {
  resolveRulePack,
  type ComputeInput,
  type ExemptionKind,
  type PayrollResult,
  type TdsPayload,
} from '@hrms/payroll-engine';

/** The Indian financial year (April-March) a YYYY-MM-DD date belongs to. */
export function financialYearOf(date: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) throw new Error(`not an ISO date: ${date}`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) throw new Error(`not an ISO date: ${date}`);
  const start = month >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, '0')}`;
}

export interface TdsLedgerDetail {
  /** This month's taxable salary after monthly exemptions (paise). */
  monthlyTaxablePaise: string;
  /** Professional tax deducted this month (paise). */
  ptPaise: string;
  monthsElapsedBefore: number;
  ytdTaxableBeforePaise: string;
  ytdTdsBeforePaise: string;
}

export interface TdsLedgerRow {
  employeeId: string;
  fy: string;
  regime: 'NEW' | 'OLD';
  taxablePaisa: string;
  taxPaisa: string;
  ytdTaxPaisa: string;
  detail: TdsLedgerDetail;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function unsigned(value: unknown, label: string): bigint {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) {
    throw new Error(`TDS line trace has no usable ${label}`);
  }
  return BigInt(value);
}

/**
 * The ledger row for one employee's computed result, or null when the engine
 * did not compute TDS for them (no declaration, or no TDS line).
 */
export function tdsLedgerRowFor(
  input: ComputeInput,
  employeeResult: PayrollResult,
  fy: string,
): TdsLedgerRow | null {
  const tds = input.snapshot.tds;
  if (!tds) return null;
  const line = employeeResult.lines.find((candidate) => {
    if (candidate.code !== 'TDS' || candidate.kind !== 'DEDUCTION') return false;
    const rule = asRecord(candidate.trace)?.['rule'];
    return typeof rule === 'string' && rule.startsWith('TDS.monthly.');
  });
  if (!line) return null;

  const inputs = asRecord(asRecord(line.trace)?.['inputs']);
  if (!inputs) {
    throw new Error(
      `TDS line of employee ${input.snapshot.employeeId} has no trace inputs; cannot post the TDS ledger row`,
    );
  }
  const taxableIncomePaise = unsigned(inputs['taxableIncomePaise'], 'taxableIncomePaise');
  const currentMonthTaxablePaise = unsigned(
    inputs['currentMonthTaxablePaise'],
    'currentMonthTaxablePaise',
  );
  // THIS month's taxable salary AFTER exemptions, computed the way the
  // engine computed it (packages/payroll-engine/src/tds.ts): each kind's
  // monthly exemption is capped over the remaining months by its annual cap.
  // The trace's `monthlyExemptions` map is the per-component monthly figure
  // BEFORE that annual cap scaling, so summing it directly would overstate
  // the exemption when an annual cap binds (e.g. a GIFT component capped at
  // ₹15,000 for the year). Replaying the two-line cap rule against the same
  // rule pack keeps the ledger's taxable salary identical to the engine's.
  const pack = resolveRulePack<TdsPayload>(input.rulePacks, 'TDS', input.period.periodEnd);
  const regime = pack.payload.regimes[tds.regime];
  const allowed = new Set<ExemptionKind>(regime.availableExemptions);
  const remaining = new Decimal(Math.max(1, 12 - tds.monthsElapsedBefore));
  const rawExemptions = inputs['monthlyExemptions'];
  let ruleMonthly: Record<string, unknown> = {};
  if (typeof rawExemptions === 'string' && rawExemptions.length > 0) {
    const parsed = asRecord(JSON.parse(rawExemptions));
    if (!parsed) throw new Error('TDS line trace has a malformed monthlyExemptions value');
    ruleMonthly = parsed;
  }
  let recurringExemption = new Decimal(0);
  for (const kind of Object.keys(pack.payload.exemptions) as ExemptionKind[]) {
    if (!allowed.has(kind)) continue;
    const raw = ruleMonthly[kind];
    const monthly = new Decimal(typeof raw === 'string' && /^\d+$/.test(raw) ? raw : '0');
    const rule = pack.payload.exemptions[kind];
    let recurring = monthly;
    if (rule.annualCapPaise !== null) {
      const cap = new Decimal(rule.annualCapPaise.toString());
      if (monthly.mul(remaining).gt(cap)) recurring = cap.div(remaining);
    }
    recurringExemption = recurringExemption.plus(recurring);
  }
  const monthlyTaxablePaise = fromDecimal(
    Decimal.max(
      new Decimal(0),
      new Decimal(currentMonthTaxablePaise.toString()).minus(recurringExemption),
    ),
    RoundingMode.HALF_UP,
  );

  const taxPaise = BigInt(line.amountPaise.toString());
  const ytdBefore = BigInt(tds.ytdTdsPaise.toString());
  let ptPaise = 0n;
  for (const candidate of employeeResult.lines) {
    if (candidate.code === 'PT' && candidate.kind === 'DEDUCTION') {
      ptPaise += BigInt(candidate.amountPaise.toString());
    }
  }

  return {
    employeeId: input.snapshot.employeeId,
    fy,
    regime: tds.regime,
    taxablePaisa: taxableIncomePaise.toString(),
    taxPaisa: taxPaise.toString(),
    ytdTaxPaisa: (ytdBefore + taxPaise).toString(),
    detail: {
      monthlyTaxablePaise: monthlyTaxablePaise.toString(),
      ptPaise: ptPaise.toString(),
      monthsElapsedBefore: tds.monthsElapsedBefore,
      ytdTaxableBeforePaise: tds.ytdTaxablePaise.toString(),
      ytdTdsBeforePaise: ytdBefore.toString(),
    },
  };
}

/**
 * Append the TDS ledger row of one employee inside the run's transaction.
 * Returns the row written (or null when the employee had no TDS computation).
 */
export async function writeTdsLedgerForResult(args: {
  client: pg.PoolClient;
  tenantId: string;
  runId: string;
  periodId: string;
  periodStart: string;
  input: ComputeInput;
  employeeResult: PayrollResult;
}): Promise<TdsLedgerRow | null> {
  const row = tdsLedgerRowFor(args.input, args.employeeResult, financialYearOf(args.periodStart));
  if (!row) return null;
  await args.client.query(
    `INSERT INTO tds_ledger
       (tenant_id, employee_id, fy, period_id, run_id, regime,
        taxable_paisa, tax_paisa, ytd_tax_paisa, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb)
     ON CONFLICT (tenant_id, run_id, employee_id) DO NOTHING`,
    [
      args.tenantId,
      row.employeeId,
      row.fy,
      args.periodId,
      args.runId,
      row.regime,
      row.taxablePaisa,
      row.taxPaisa,
      row.ytdTaxPaisa,
      JSON.stringify(row.detail),
    ],
  );
  return row;
}

export interface TdsYtd {
  /** Taxable salary after exemptions of the earlier months (paise). */
  taxable: bigint;
  /** TDS deducted in the earlier months (paise). */
  tds: bigint;
  /** Professional tax deducted in the earlier months (paise). */
  pt: bigint;
}

/**
 * The year-to-date figures of the financial year BEFORE `beforePeriodStart`,
 * per employee: the inputs the engine's TDS projection carries forward.
 */
export async function readPriorTdsYtd(
  client: pg.PoolClient,
  employeeIds: readonly string[],
  fy: string,
  beforePeriodStart: string,
): Promise<Map<string, TdsYtd>> {
  const ytd = new Map<string, TdsYtd>();
  if (employeeIds.length === 0) return ytd;
  const { rows } = await client.query<{
    employee_id: string;
    period_id: string;
    monthly_taxable_paisa: string;
    tax_paisa: string;
    pt_paisa: string;
  }>(
    `SELECT l.employee_id, l.period_id,
            coalesce(l.detail->>'monthlyTaxablePaise', '0') AS monthly_taxable_paisa,
            l.tax_paisa::text AS tax_paisa,
            coalesce(l.detail->>'ptPaise', '0') AS pt_paisa
       FROM tds_ledger l
       JOIN payroll_runs r ON r.tenant_id = l.tenant_id AND r.id = l.run_id
       JOIN payroll_periods p ON p.tenant_id = l.tenant_id AND p.id = l.period_id
      WHERE l.employee_id = ANY($1::uuid[])
        AND l.fy = $2
        AND p.start_date < $3::date
        AND r.status NOT IN ('VOIDED', 'SUPERSEDED')
      ORDER BY l.employee_id, p.start_date, r.created_at DESC, l.id DESC`,
    [employeeIds, fy, beforePeriodStart],
  );
  const seen = new Set<string>();
  for (const row of rows) {
    // One period, ONE figure: a month that was run twice keeps the latest
    // run's ledger entry, exactly as the certificate does.
    const periodKey = `${row.employee_id}:${row.period_id}`;
    if (seen.has(periodKey)) continue;
    seen.add(periodKey);
    const current = ytd.get(row.employee_id) ?? { taxable: 0n, tds: 0n, pt: 0n };
    current.taxable += BigInt(row.monthly_taxable_paisa);
    current.tds += BigInt(row.tax_paisa);
    current.pt += BigInt(row.pt_paisa);
    ytd.set(row.employee_id, current);
  }
  return ytd;
}
