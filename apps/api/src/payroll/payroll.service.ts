/**
 * Payroll runs.
 *
 * The engine is pure, so the service's job is to assemble inputs, run the
 * engine, and write the result immutably:
 *
 *   preview  → compute only, nothing written (used by the UI and by the
 *              golden-dataset reconciliation against the incumbent payroll).
 *   run      → compute, then persist the frozen inputs, the money lines and the
 *              statements in ONE transaction, with the run hash.
 *   approve  → maker-checker: a second, different user signs the run off.
 *
 * Nothing is ever updated in place. A corrected run is a new run.
 */
import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import {
  computePayrollRun,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type RulePack,
  type RunResult,
} from '@hrms/payroll-engine';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { RulePacksService } from '../rule-packs/rule-packs.service.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { loadConfig } from '../config.js';
import {
  ValidationError,
  isUuid,
  requireDate,
  requireObject,
  requireUuidArray,
} from '../common/validation.js';
import { SnapshotAssembler } from './snapshot-assembler.js';

export interface PayrollRequest {
  period: { periodStart: string; periodEnd: string; financialYear?: string };
  policy?: Partial<PayrollPolicy>;
  /** Production path — employees are loaded from the database. */
  employeeIds?: string[];
  /** Harness path — complete snapshots supplied by the caller (no DB read). */
  snapshots?: EmployeeSnapshot[];
  entityId?: string;
}

/**
 * House defaults. A tenant may override them per run; anything the law fixes
 * (statutory rates, wage base) is NOT a policy value - it lives in rule-packs.
 */
const DEFAULT_POLICY: PayrollPolicy = {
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

export interface RunSummary {
  runId: string;
  status: string;
  engineVersion: string;
  runHash: string;
  totalGrossPaise: string;
  totalDeductionsPaise: string;
  totalNetPaise: string;
  totalEmployerPaise: string;
  employeeCount: number;
  blockers: { employeeCode: string; code: string; message: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
}

@Injectable()
export class PayrollService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RulePacksService) private readonly rulePacks: RulePacksService,
    @Inject(SnapshotAssembler) private readonly assembler: SnapshotAssembler,
  ) {}

  /** Compute without writing anything. */
  async preview(context: TenantContext, request: PayrollRequest): Promise<RunResult> {
    this.validateRequest(context, request);
    const packs = await this.rulePacks.effective(context.tenantId);
    const inputs = await this.buildInputs(context, request, packs);
    return computePayrollRun(inputs, packs);
  }

  /** Compute and persist an immutable run. */
  async createRun(context: TenantContext, request: PayrollRequest): Promise<RunSummary> {
    this.validateRequest(context, request);
    const packs = await this.rulePacks.effective(context.tenantId);
    const inputs = await this.buildInputs(context, request, packs);

    return this.db.withTenant(context.tenantId, async (client) => {
      const periodId = await this.resolvePeriod(client, context.tenantId, request);
      const entityId = request.entityId ?? (await this.defaultEntity(client, context.tenantId));

      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO payroll_runs
           (tenant_id, period_id, entity_id, status, run_kind, engine_version, created_by)
         VALUES ($1, $2, $3, 'COMPUTING', 'REGULAR', '0.2.0', $4)
         RETURNING id`,
        [context.tenantId, periodId, entityId, context.userId],
      );
      const runId = rows[0]!.id;

      const result = computePayrollRun(inputs, packs);

      for (const input of inputs) {
        const employeeResult = result.results.find(
          (entry) => entry.employeeId === input.snapshot.employeeId,
        );
        if (!employeeResult) continue;
        await client.query(
          `INSERT INTO payroll_inputs_snapshot
             (tenant_id, run_id, employee_id, input_rev, payload, hash)
           VALUES ($1, $2, $3, 1, $4::jsonb, $5)`,
          [
            context.tenantId,
            runId,
            input.snapshot.employeeId,
            JSON.stringify(input.snapshot, (_, value) =>
              typeof value === 'bigint' ? value.toString() : value,
            ),
            employeeResult.inputHash,
          ],
        );

        let seq = 0;
        for (const line of employeeResult.lines) {
          await client.query(
            `INSERT INTO payroll_lines
               (tenant_id, run_id, employee_id, component_code, kind, amount_paisa, qty,
                rate_paisa, formula_ref, trace, rule_pack_versions, seq)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11::jsonb, $12)`,
            [
              context.tenantId,
              runId,
              input.snapshot.employeeId,
              line.code,
              line.kind === 'INFORMATIONAL' ? 'INFO' : line.kind,
              line.amountPaise.toString(),
              line.quantity ?? null,
              line.rate?.toString() ?? null,
              line.trace?.formula ?? null,
              JSON.stringify(line.trace ?? {}, (_, value) =>
                typeof value === 'bigint' ? value.toString() : value,
              ),
              JSON.stringify(employeeResult.rulePackVersions),
              seq++,
            ],
          );
        }

        await client.query(
          `INSERT INTO payroll_statements
             (tenant_id, run_id, employee_id, gross_paisa, deductions_paisa, net_paisa,
              employer_cost_paisa, output_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            context.tenantId,
            runId,
            input.snapshot.employeeId,
            employeeResult.grossPaise.toString(),
            employeeResult.employeeDeductionsPaise.toString(),
            employeeResult.netPaise.toString(),
            employeeResult.employerContributionsPaise.toString(),
            employeeResult.outputHash,
          ],
        );
      }

      await client.query(
        `UPDATE payroll_runs
            SET status = 'COMPUTED', snapshot_hash = $2
          WHERE tenant_id = $1 AND id = $3`,
        [context.tenantId, result.runHash, runId],
      );

      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
         VALUES ($1, $2, 'payroll.run.computed', 'payroll_run', $3, $4::jsonb)`,
        [
          context.tenantId,
          context.userId,
          runId,
          JSON.stringify({
            engineVersion: '0.2.0',
            employees: result.results.length,
            runHash: result.runHash,
            blockers: result.blockers.length,
          }),
        ],
      );

      return {
        runId,
        status: 'COMPUTED',
        engineVersion: '0.2.0',
        runHash: result.runHash,
        totalGrossPaise: result.totalGrossPaise.toString(),
        totalDeductionsPaise: result.totalDeductionsPaise.toString(),
        totalNetPaise: result.totalNetPaise.toString(),
        totalEmployerPaise: result.totalEmployerPaise.toString(),
        employeeCount: result.results.length,
        blockers: result.blockers,
        warnings: result.warnings,
      };
    });
  }

  /** Maker-checker approval. The approver must differ from the creator. */
  async approve(context: TenantContext, runId: string): Promise<RunSummary> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        status: string;
        engine_version: string;
        snapshot_hash: string | null;
        created_by: string | null;
      }>(
        `SELECT id, status, engine_version, snapshot_hash, created_by
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId],
      );
      const run = rows[0];
      if (!run) throw new NotFoundException('payroll run not found');
      if (run.status !== 'COMPUTED' && run.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`run is ${run.status}, not awaiting approval`);
      }
      if (run.created_by === context.userId) {
        throw new BadRequestException(
          'Maker-checker: the approver must be a different user from the creator.',
        );
      }
      await client.query(
        `UPDATE payroll_runs
            SET status = 'APPROVED', approved_by = $3, approved_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId, context.userId],
      );
      await client.query(
        `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id)
         VALUES ($1, $2, 'payroll.run.approved', 'payroll_run', $3)`,
        [context.tenantId, context.userId, runId],
      );

      const totals = await client.query<{
        gross: string;
        deductions: string;
        net: string;
        employer: string;
        count: string;
      }>(
        `SELECT coalesce(sum(gross_paisa), 0) AS gross,
                coalesce(sum(deductions_paisa), 0) AS deductions,
                coalesce(sum(net_paisa), 0) AS net,
                coalesce(sum(employer_cost_paisa), 0) AS employer,
                count(*) AS count
           FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      const totalsRow = totals.rows[0]!;
      return {
        runId,
        status: 'APPROVED',
        engineVersion: run.engine_version,
        runHash: run.snapshot_hash ?? '',
        totalGrossPaise: String(totalsRow.gross),
        totalDeductionsPaise: String(totalsRow.deductions),
        totalNetPaise: String(totalsRow.net),
        totalEmployerPaise: String(totalsRow.employer),
        employeeCount: Number(totalsRow.count),
        blockers: [],
        warnings: [],
      };
    });
  }

  /** Read a run with its lines — always inside the tenant context. */
  async getRun(
    context: TenantContext,
    runId: string,
  ): Promise<{ run: unknown; lines: unknown[]; statements: unknown[] }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query(
        `SELECT id, status, engine_version, snapshot_hash, created_by, approved_by, created_at
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId],
      );
      if (run.rows.length === 0) throw new NotFoundException('payroll run not found');
      const lines = await client.query(
        `SELECT employee_id, component_code,
                CASE kind WHEN 'INFO' THEN 'INFORMATIONAL' ELSE kind END AS kind,
                amount_paisa, seq, trace
           FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2
          ORDER BY employee_id, seq`,
        [context.tenantId, runId],
      );
      const statements = await client.query(
        `SELECT employee_id, gross_paisa, deductions_paisa, net_paisa, output_hash
           FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      return { run: run.rows[0], lines: lines.rows, statements: statements.rows };
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  /**
   * Everything that reaches SQL is validated here. A bad UUID or date must be
   * a 400 with a clear message, never a 500 from Postgres.
   */
  private validateRequest(context: TenantContext, request: PayrollRequest): void {
    try {
      const period = requireObject(request.period, 'period');
      requireDate(period['periodStart'], 'period.periodStart');
      requireDate(period['periodEnd'], 'period.periodEnd');
      if (String(period['periodStart']) > String(period['periodEnd'])) {
        throw new ValidationError('period.periodStart must not be after period.periodEnd');
      }
      if (request.entityId !== undefined && !isUuid(request.entityId)) {
        throw new ValidationError('entityId must be a uuid');
      }
      if (request.employeeIds !== undefined) {
        requireUuidArray(request.employeeIds, 'employeeIds');
      }
      if (request.snapshots !== undefined) {
        if (!Array.isArray(request.snapshots)) {
          throw new ValidationError('snapshots must be an array');
        }
        if (!this.inlineSnapshotsAllowed()) {
          throw new ValidationError(
            'inline snapshots are disabled on this deployment — pass employeeIds instead',
          );
        }
        for (const snapshot of request.snapshots) {
          if (!isUuid(snapshot.employeeId)) {
            throw new ValidationError('every snapshot needs a uuid employeeId');
          }
        }
      }
      if (request.employeeIds === undefined && request.snapshots === undefined) {
        throw new ValidationError('provide employeeIds or snapshots');
      }
    } catch (error) {
      if (error instanceof ValidationError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    void context;
  }

  /**
   * Inline snapshots carry caller-supplied MONEY and bypass the employee
   * master, so they are a harness feature only — never available in
   * production unless explicitly switched on.
   */
  private inlineSnapshotsAllowed(): boolean {
    if (process.env['ALLOW_INLINE_SNAPSHOTS'] === 'true') return true;
    return loadConfig().authMode === 'dev';
  }

  private async buildInputs(
    context: TenantContext,
    request: PayrollRequest,
    packs: readonly RulePack[],
  ): Promise<Parameters<typeof computePayrollRun>[0]> {
    const policy: PayrollPolicy = {
      ...DEFAULT_POLICY,
      ...(request.policy ?? {}),
    } as PayrollPolicy;

    const snapshots: EmployeeSnapshot[] = [];
    if (request.snapshots && request.snapshots.length > 0) {
      snapshots.push(...request.snapshots);
    } else if (request.employeeIds && request.employeeIds.length > 0) {
      const assembled = await this.assembler.assemble(
        context.tenantId,
        request.employeeIds,
        request.period,
      );
      snapshots.push(...assembled.map((entry) => entry.snapshot));
    } else {
      throw new BadRequestException('provide employeeIds or snapshots');
    }

    return snapshots.map((snapshot) => ({
      snapshot,
      period: {
        periodStart: request.period.periodStart,
        periodEnd: request.period.periodEnd,
        financialYear: request.period.financialYear ?? '2026-27',
      },
      policy,
      // The engine resolves law PER EMPLOYEE from this list (PF/ESI segments,
      // state PT/LWF). An empty list would mean "no law in force".
      rulePacks: packs,
    }));
  }

  private async resolvePeriod(
    client: pg.PoolClient,
    tenantId: string,
    request: PayrollRequest,
  ): Promise<string> {
    const year = Number(request.period.periodStart.slice(0, 4));
    const month = Number(request.period.periodStart.slice(5, 7));
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO payroll_periods (tenant_id, year, month, start_date, end_date)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (tenant_id, year, month)
       DO UPDATE SET start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date
       RETURNING id`,
      [tenantId, year, month, request.period.periodStart, request.period.periodEnd],
    );
    return rows[0]!.id;
  }

  private async defaultEntity(client: pg.PoolClient, tenantId: string): Promise<string> {
    const { rows } = await client.query<{ id: string }>(
      `SELECT id FROM legal_entities WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`,
      [tenantId],
    );
    if (rows.length === 0) {
      throw new BadRequestException(
        'no legal entity configured for this tenant — create one before running payroll',
      );
    }
    return rows[0]!.id;
  }
}
