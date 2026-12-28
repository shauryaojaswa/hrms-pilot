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
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  ENGINE_VERSION,
  canonicalize,
  computePayrollRun,
  computePayrollRunAsync,
  type EmployeeSnapshot,
  type PayrollPolicy,
  type RulePack,
  type RunResult,
} from '@hrms/payroll-engine';
import type pg from 'pg';
import { periodProblem, type PayrollCalendar } from './payroll-calendar.js';
import { generatePeriods, type EffectiveCycle, type GeneratedPeriod } from './period-generator.js';
import {
  loadTenantPolicyForDate,
  readPolicyPatch,
  saveTenantPolicy,
} from './payroll-policy.js';
import { writeAuditLog } from '../audit/audit-log.js';
import {
  assembleSnapshots,
  createRunRow,
  isSettlementRunKind,
  loadEffectivePacks,
  recordStep,
  type SettlementInput,
} from '@hrms/payroll-runner';
import {
  computeAndPersistFrozenChunk,
  finalizeFrozenRun,
  freezeRunInputs,
  resolveFinancialYear,
  withFrozenSnapshotTransaction,
} from '../../../../packages/payroll-runner/src/run-orchestration.js';
import { DatabaseService } from '../db/database.service.js';
import { NotificationDispatcher } from '../notifications/notification-dispatcher.js';
import { notifyPayrollReadyForApproval } from '../notifications/notification-producers.js';
import { RulePacksService } from '../rule-packs/rule-packs.service.js';
import { financialYearOf, tdsFormForPeriod } from '../exports/tds-form.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { loadConfig } from '../config.js';
import { createHash } from 'node:crypto';
import {
  ValidationError,
  isUuid,
  requireDate,
  requireObject,
  requireUuidArray,
} from '../common/validation.js';

export interface PayrollRequest {
  period: { periodStart: string; periodEnd: string; financialYear?: string };
  policy?: Partial<PayrollPolicy>;
  /** Production path — employees are loaded from the database. */
  employeeIds?: string[];
  /** Harness path — complete snapshots supplied by the caller (no DB read). */
  snapshots?: EmployeeSnapshot[];
  entityId?: string;
  /** Run kind. Drives engine terminal-dues logic. */
  runKind?: 'REGULAR' | 'OFF_CYCLE' | 'ARREARS' | 'SUPPLEMENTARY' | 'SETTLEMENT' | 'FINAL_SETTLEMENT' | 'FULL_AND_FINAL' | 'FNF' | 'BONUS';
  /**
   * Per-employee decisions for a full-and-final settlement run.
   *
   * `noticePayDays` is explicit (0 = notice was served, null = not recorded
   * and the engine warns); `leaveEncashmentDays` overrides the balance the
   * assembler derives from encashable leave ledger rows when omitted.
   */
  settlementInputs?: SettlementInput[];
  /** When true, compute and persist synchronously (legacy path). Default: false (enqueue). */
  sync?: boolean;
}

const RUN_KINDS = new Set([
  'REGULAR',
  'OFF_CYCLE',
  'ARREARS',
  'SUPPLEMENTARY',
  'SETTLEMENT',
  'FINAL_SETTLEMENT',
  'FULL_AND_FINAL',
  'FNF',
  'BONUS',
]);

/** A day quantity: finite, non-negative, at most two decimals and a sane cap. */
function isDayQuantity(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1000 &&
    Math.abs(value * 100 - Math.round(value * 100)) < 1e-6
  );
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
  /** REGULAR, OFF_CYCLE, ARREARS, SUPPLEMENTARY, settlement kinds, BONUS. */
  runKind?: string;
  /**
   * Why the run failed, when it failed.
   *
   * A FAILED run that carries no reason is a screen saying "broken" with
   * nothing to act on. The reason is recorded the moment the failure is -
   * by the worker, or by the reconciliation that brings back a run whose
   * marking write was lost - and it is owed to whoever reads the screen.
   */
  failureReason?: string | null;
  /**
   * When the run was created - i.e. when computing started.
   *
   * A run that says "Computing" owes the reader a clock: how long has it been
   * here? Without the start time the screen cannot tell a run that started two
   * seconds ago from one that has been stuck since last week.
   */
  createdAt?: string;
  engineVersion: string;
  runHash: string;
  /**
   * The Indian financial year the run pays ('YYYY-YY'), derived from the
   * dates of its period (April-March). The statutory forms of a run follow
   * this year, not the other way round.
   */
  financialYear?: string;
  /**
   * The month and year the run pays.
   *
   * Without these a screen cannot say WHICH month a run is for, and shows a
   * truncated run id instead - which tells a payroll manager nothing.
   */
  periodYear?: number;
  periodMonth?: number;
  /**
   * Which TDS-on-salary form and section this run's TDS statement uses.
   *
   * It is NOT a constant: Form 24Q under section 192 for FY 2025-26 and
   * earlier, Form 138 under section 392(1) of the Income-tax Act 2025 from
   * FY 2026-27. The rule lives in apps/api/src/exports/tds-form.ts, so the
   * screen and the file can never name different forms.
   */
  tdsForm?: { form: string; label: string; section: string; financialYear: string };
  totalGrossPaise: string;
  totalDeductionsPaise: string;
  totalNetPaise: string;
  /**
   * What the employer has to REMIT: the per-employee contributions PLUS the
   * establishment-level minimums (the EPF admin floor and the employer LWF
   * floor), which the employer owes whether or not the per-employee
   * collection reached them.
   */
  totalEmployerPaise: string;
  /** The EPF admin establishment minimum top-up — already inside totalEmployerPaise. */
  pfAdminTopUpPaise?: string;
  /** The employer LWF establishment minimum top-up — already inside totalEmployerPaise. */
  lwfEmployerMinTopUpPaise?: string;
  employeeCount: number;
  employeesDone?: number;
  employeesTotal?: number;
  progress?: { done: number; total: number };
  blockers: { employeeCode: string; code: string; message: string }[];
  warnings: { employeeCode: string; code: string; message: string; scope?: string }[];
}

@Injectable()
export class PayrollService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RulePacksService) private readonly rulePacks: RulePacksService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
  ) {}

  /** Compute without writing anything. */
  async preview(context: TenantContext, request: PayrollRequest): Promise<RunResult> {
    this.validateRequest(context, request, 'preview');
    request = await this.withTenantPolicy(context, request);
    const packs = await this.rulePacks.effective(context.tenantId);
    const inputs = await this.buildInputs(context, request, packs);
    // The YIELDING form: a preview of a hundred employees is about a second and
    // a half of straight-line CPU, and on a single-threaded server that is a
    // second and a half in which nobody else is served - the noisy-neighbour
    // drill measured a quiet tenant's read p95 at 4.4 s while another tenant
    // previewed. The output is identical; the loop just breathes.
    return computePayrollRunAsync(inputs, packs, { yieldEvery: 5 });
  }

  /** Compute and persist an immutable run. */
  async createRun(context: TenantContext, request: PayrollRequest): Promise<RunSummary> {
    this.validateRequest(context, request, 'run');
    request = await this.withTenantPolicy(context, request);
    if (request.sync) {
      return this.createRunSync(context, request);
    }
    return this.createRunAsync(context, request);
  }

  private async createRunSync(context: TenantContext, request: PayrollRequest): Promise<RunSummary> {
    // AUTHORISATION FIRST. The entity scope is checked before the run is even
    // looked for, and in its own transaction so the refusal is recorded: a
    // caller who may not run payroll for an entity gets a 403 whether or not a
    // run for that entity already exists. The order matters — the idempotent
    // replay used to come first, so a manager bound to one legal entity was
    // handed the OTHER entity's run with a 201 instead of a 403.
    const entityId = await this.authoriseEntity(context, request, 'run.create');
    const employeeIds = await this.resolveEmployeeIds(context, request);
    this.assertSettlementInputsInRun(request, employeeIds);
    const policy = this.effectivePolicy(request);

    // F-03/F-04/F-05/F-24: the sync path runs the SAME three-phase frozen
    // pipeline as the worker inside ONE REPEATABLE READ transaction:
    // freeze live inputs once → compute/persist statements from the frozen
    // snapshots → finalize from the stored statements. There is no live-data
    // re-read after the freeze and no second persistence implementation.
    //
    // Concurrent identical/different requests on the same period can hit a
    // serialization failure or the active-run unique index under REPEATABLE
    // READ; retrying the whole transaction lets identical requests coalesce on
    // the committed run (request_hash) and leaves different requests with the
    // honest unique-conflict response.
    let outcome: { summary: RunSummary } | null = null;
    let lastError: unknown;
    for (let attempt = 0; attempt < 5 && outcome === null; attempt++) {
      try {
        outcome = await withFrozenSnapshotTransaction(
          loadConfig().appDatabaseUrl,
          context.tenantId,
          async (client): Promise<{ summary: RunSummary }> => {
            const periodId = await this.resolvePeriod(client, context.tenantId, request);
            const packs = await loadEffectivePacks(client);
            const requestHash = this.runRequestHash(context, request, employeeIds, entityId, packs);

            // Idempotency: the same request returns the existing run.
            const existing = await client.query<{ id: string }>(
              `SELECT id FROM payroll_runs WHERE tenant_id = $1 AND request_hash = $2 LIMIT 1`,
              [context.tenantId, requestHash],
            );
            if (existing.rows.length > 0) {
              return {
                summary: await this.summariseRun(
                  client,
                  context.tenantId,
                  existing.rows[0]!.id,
                  employeeIds.length,
                ),
              };
            }

            const runId = await createRunRow({
              client,
              tenantId: context.tenantId,
              periodId,
              entityId,
              userId: context.userId,
              engineVersion: ENGINE_VERSION,
              runKind: request.runKind,
            });
            await client.query(
              `UPDATE payroll_runs
                  SET status = 'COMPUTING',
                      total_employee_count = $2,
                      computed_employee_count = 0,
                      request_hash = $3
                WHERE tenant_id = $1 AND id = $4`,
              [context.tenantId, employeeIds.length, requestHash, runId],
            );

            const frozen = await freezeRunInputs(client, {
              tenantId: context.tenantId,
              runId,
              employeeIds,
              period: {
                periodStart: request.period.periodStart,
                periodEnd: request.period.periodEnd,
                financialYear: resolveFinancialYear(
                  request.period.periodStart,
                  request.period.financialYear,
                ),
              },
              policy,
              runKind: request.runKind,
              settlementInputs: request.settlementInputs ?? [],
              engineVersion: ENGINE_VERSION,
              providedSnapshots: request.snapshots,
            });
            await computeAndPersistFrozenChunk(client, {
              tenantId: context.tenantId,
              runId,
              employeeIds: frozen.employeeIds,
            });
            const finalized = await finalizeFrozenRun(client, {
              tenantId: context.tenantId,
              runId,
              actorId: context.userId,
              requestHash,
            });
            const count = finalized.employeeCount;
            const summary: RunSummary = {
              runId,
              status: finalized.status,
              runKind: request.runKind ?? 'REGULAR',
              engineVersion: finalized.engineVersion,
              runHash: finalized.runHash,
              totalGrossPaise: finalized.totalGrossPaise,
              totalDeductionsPaise: finalized.totalDeductionsPaise,
              totalNetPaise: finalized.totalNetPaise,
              totalEmployerPaise: finalized.totalEmployerPaise,
              pfAdminTopUpPaise: finalized.pfAdminTopUpPaise,
              lwfEmployerMinTopUpPaise: finalized.lwfEmployerMinTopUpPaise,
              employeeCount: count,
              employeesDone: count,
              employeesTotal: count,
              progress: { done: count, total: count },
              blockers: finalized.blockers,
              warnings: finalized.warnings,
            };
            return { summary };
          },
        );
      } catch (error) {
        lastError = error;
        const code = (error as { code?: string } | null)?.code;
        if (code !== '40001' && code !== '40P01' && code !== '23505') throw error;
        await new Promise((resolve) => setTimeout(resolve, 10 + attempt * 15));
      }
    }
    if (outcome === null) throw lastError;
    const summary = outcome.summary;

    // The run is computed and waiting for a second person: tell every approver
    // EXCEPT the preparer (maker-checker). The run is already durable at this
    // point, so a message that could not be queued is the smaller failure and
    // never fails the run. The dispatcher dedupes on the run, so a retried
    // request does not tell anybody twice.
    if (summary.status === 'COMPUTED') {
      try {
        await notifyPayrollReadyForApproval(this.dispatcher, this.db, {
          tenantId: context.tenantId,
          runId: summary.runId,
          blockers: summary.blockers.length,
          warnings: summary.warnings.length,
        });
      } catch {
        /* the run is computed; the message is the smaller failure */
      }
    }
    return summary;
  }

  private async createRunAsync(context: TenantContext, request: PayrollRequest): Promise<RunSummary> {
    let employeeIds = request.employeeIds;
    if ((!employeeIds || employeeIds.length === 0) && request.snapshots && request.snapshots.length > 0) {
      // Inline snapshots cannot be worker-processed; fall back to sync.
      return this.createRunSync(context, request);
    }
    if (!employeeIds || employeeIds.length === 0) {
      employeeIds = await this.allActiveEmployeeIds(context.tenantId);
    }
    if (employeeIds.length === 0) {
      throw new BadRequestException('no employees to pay — add employees for this tenant first');
    }

    // AUTHORISATION FIRST — the same rule as the synchronous path, and the
    // same order: the entity scope is settled before the idempotency lookup,
    // so a replay can never hand back a run of an entity the caller may not
    // touch.
    const entityId = await this.authoriseEntity(context, request, 'run.create');

    // The employee list is CANONICALISED before it is hashed: the same
    // employees in a different order are the same request.
    const canonicalIds = [...employeeIds].sort();
    this.assertSettlementInputsInRun(request, canonicalIds);

    const chunkSize = 25;

    return this.db.withTenant(context.tenantId, async (client) => {
      const periodId = await this.resolvePeriod(client, context.tenantId, request);
      // Hash with the same effective packs the worker will freeze (read in
      // this transaction rather than the short-lived in-memory pack cache).
      const packs = await loadEffectivePacks(client);
      const requestHash = this.runRequestHash(context, request, canonicalIds, entityId, packs);

      // Idempotency: the same request returns the existing run.
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM payroll_runs WHERE tenant_id = $1 AND request_hash = $2 LIMIT 1`,
        [context.tenantId, requestHash],
      );
      if (existing.rows.length > 0) {
        return this.summariseRun(client, context.tenantId, existing.rows[0]!.id, canonicalIds.length);
      }

      const runId = await createRunRow({
        client,
        tenantId: context.tenantId,
        periodId,
        entityId,
        userId: context.userId,
        engineVersion: ENGINE_VERSION,
        runKind: request.runKind,
      });

      await client.query(
        `UPDATE payroll_runs
            SET status = 'COMPUTING',
                total_employee_count = $2,
                computed_employee_count = 0,
                chunk_size = $3,
                request_hash = $4
          WHERE tenant_id = $1 AND id = $5`,
        [context.tenantId, canonicalIds.length, chunkSize, requestHash, runId],
      );

      await recordStep({ client, tenantId: context.tenantId, runId, step: 'compute', status: 'PENDING' });

      // The queue is configurable so that a TEST can own one. The worker test
      // used to share the production queue with every other test file, so its
      // claim could take another file's job - and its second claim then found
      // nothing, which looked like a worker bug and was a shared queue.
      const queue = process.env.PAYROLL_QUEUE ?? 'payroll.run';
      await client.query(
        `INSERT INTO jobs (tenant_id, queue, payload)
         VALUES ($1, $2, $3::jsonb)`,
        [
          context.tenantId,
          queue,
          JSON.stringify({
            runId,
            employeeIds: canonicalIds,
            period: request.period,
            entityId,
            userId: context.userId,
            chunkSize,
            runKind: request.runKind ?? 'REGULAR',
            settlementInputs: request.settlementInputs ?? [],
            // The EFFECTIVE policy travels with the job. Without it the worker
            // fell back to its own house defaults, so the same request paid a
            // different amount on the queued path than on the sync path and
            // in the preview - two payrolls for one month, decided by which
            // door the request came through.
            policy: this.effectivePolicy(request),
          }),
        ],
      );

      return {
        runId,
        status: 'COMPUTING',
        runKind: request.runKind ?? 'REGULAR',
        engineVersion: ENGINE_VERSION,
        runHash: '',
        totalGrossPaise: '0',
        totalDeductionsPaise: '0',
        totalNetPaise: '0',
        totalEmployerPaise: '0',
        pfAdminTopUpPaise: '0',
        lwfEmployerMinTopUpPaise: '0',
        employeeCount: 0,
        employeesDone: 0,
        employeesTotal: canonicalIds.length,
        progress: { done: 0, total: canonicalIds.length },
        blockers: [],
        warnings: [],
      };
    });
  }

  /** Maker-checker approval. The approver must differ from the creator. */
  /**
   * Lock a run: the month's numbers are final.
   *
   * A lock follows approval and re-checks the financial gates ? a locked run is
   * what the bank file and the statutory exports are built from, so it must be
   * clean at the moment it is locked, not merely at the moment it was approved.
   * Locking is one-way: a locked run is never edited, only superseded by a new
   * run (see the supersession status).
   */
  async lock(context: TenantContext, runId: string): Promise<RunSummary> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        status: string;
        entity_id: string;
        pf_admin_top_up_paisa: string;
        lwf_employer_min_top_up_paisa: string;
      }>(
        `SELECT id, status, entity_id,
                coalesce(pf_admin_top_up_paisa, 0) AS pf_admin_top_up_paisa,
                coalesce(lwf_employer_min_top_up_paisa, 0) AS lwf_employer_min_top_up_paisa
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2
           FOR UPDATE`,
        [context.tenantId, runId],
      );
      const run = rows[0];
      if (!run) throw new NotFoundException('payroll run not found');
      if (context.entityIds && !context.entityIds.includes(run.entity_id)) {
        await this.auditRefusal(context, 'run.lock', runId);
        throw new ForbiddenException('forbidden');
      }
      if (run.status !== 'APPROVED') {
        throw new BadRequestException(`run is ${run.status}; only an APPROVED run can be locked`);
      }

      const statements = await client.query<{
        net_paisa: string;
        result: Record<string, unknown> | null;
      }>(
        `SELECT net_paisa, result FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      let totalNet = 0n;
      let blockers = 0;
      for (const row of statements.rows) {
        totalNet += BigInt(row.net_paisa);
        const exceptions = Array.isArray((row.result ?? {})['exceptions'])
          ? ((row.result ?? {})['exceptions'] as Array<Record<string, unknown>>)
          : [];
        blockers += exceptions.filter((e) => e['severity'] === 'BLOCKER').length;
      }
      if (blockers > 0) {
        throw new BadRequestException(
          `run has ${blockers} blocker exception(s); a run with blockers cannot be locked`,
        );
      }
      if (totalNet < 0n) {
        throw new BadRequestException('run has a negative net pay and cannot be locked');
      }

      // Conditional update + RETURNING as defence in depth on top of SELECT ... FOR
      // UPDATE: a concurrent locker that waited on the row lock must get a clean
      // 400 with NO second 'payroll.run.locked' audit row (it used to return 201
      // and write a duplicate audit entry).
      const locked = await client.query<{ id: string }>(
        `UPDATE payroll_runs
            SET status = 'LOCKED', locked_at = now()
          WHERE tenant_id = $1 AND id = $2 AND status = 'APPROVED'
          RETURNING id`,
        [context.tenantId, runId],
      );
      if (locked.rows.length === 0) {
        const current = await client.query<{ status: string }>(
          `SELECT status FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
          [context.tenantId, runId],
        );
        throw new BadRequestException(
          `run is ${current.rows[0]?.status ?? 'unknown'}; only an APPROVED run can be locked`,
        );
      }
      await writeAuditLog(client, { tenantId: context.tenantId, actorId: context.userId, action: 'payroll.run.locked', entity: 'payroll_run', entityId: runId });

      const totals = await client.query<{ gross: string; deductions: string; net: string; employer: string; count: string }>(
        `SELECT coalesce(sum(gross_paisa), 0) AS gross,
                coalesce(sum(deductions_paisa), 0) AS deductions,
                coalesce(sum(net_paisa), 0) AS net,
                coalesce(sum(employer_cost_paisa), 0) AS employer,
                count(*) AS count
           FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      const totalsRow = totals.rows[0]!;
      const pfTopUp = BigInt(run.pf_admin_top_up_paisa ?? '0');
      const lwfTopUp = BigInt(run.lwf_employer_min_top_up_paisa ?? '0');
      return {
        runId,
        status: 'LOCKED',
        engineVersion: ENGINE_VERSION,
        runHash: '',
        totalGrossPaise: String(totalsRow.gross),
        totalDeductionsPaise: String(totalsRow.deductions),
        totalNetPaise: String(totalsRow.net),
        totalEmployerPaise: (BigInt(totalsRow.employer) + pfTopUp + lwfTopUp).toString(),
        pfAdminTopUpPaise: pfTopUp.toString(),
        lwfEmployerMinTopUpPaise: lwfTopUp.toString(),
        employeeCount: Number(totalsRow.count),
        blockers: [],
        warnings: [],
      };
    });
  }

  async approve(
    context: TenantContext,
    runId: string,
    acknowledgedWarnings?: string[],
  ): Promise<RunSummary> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const { rows } = await client.query<{
        id: string;
        status: string;
        engine_version: string;
        snapshot_hash: string | null;
        created_by: string | null;
        entity_id: string;
        pf_admin_top_up_paisa: string;
        lwf_employer_min_top_up_paisa: string;
      }>(
        `SELECT id, status, engine_version, snapshot_hash, created_by, entity_id,
                coalesce(pf_admin_top_up_paisa, 0) AS pf_admin_top_up_paisa,
                coalesce(lwf_employer_min_top_up_paisa, 0) AS lwf_employer_min_top_up_paisa
           FROM payroll_runs WHERE tenant_id = $1 AND id = $2
           FOR UPDATE`,
        [context.tenantId, runId],
      );
      if (rows.length === 0) throw new NotFoundException('payroll run not found');
      if (context.entityIds && !context.entityIds.includes(rows[0]!.entity_id)) {
        await this.auditRefusal(context, 'run.approve', runId);
        throw new ForbiddenException('forbidden');
      }
      const run = rows[0]!;
      if (run.status !== 'COMPUTED' && run.status !== 'PENDING_APPROVAL') {
        throw new BadRequestException(`run is ${run.status}, not awaiting approval`);
      }
      if (run.created_by === context.userId) {
        throw new BadRequestException(
          'Maker-checker: the approver must be a different user from the creator.',
        );
      }

      // Financial gates: blockers, negative net, invalid state handled above.
      const stmts = await client.query<{
        net_paisa: string;
        employee_id: string;
        result: Record<string, unknown> | null;
      }>(
        `SELECT net_paisa, employee_id, result FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2`,
        [context.tenantId, runId],
      );
      // The employees in this run and the period window: every unpaid loan
      // instalment due on or before the period end is eligible for recovery.
      const employeeIds = [...new Set(stmts.rows.map((row) => row.employee_id))];
      const period = await client.query<{ start_date: string; end_date: string }>(
        `SELECT p.start_date::text AS start_date, p.end_date::text AS end_date
           FROM payroll_periods p
           JOIN payroll_runs r ON r.tenant_id = p.tenant_id AND r.period_id = p.id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, runId],
      );
      const periodStart = period.rows[0]?.start_date ?? null;
      const periodEnd = period.rows[0]?.end_date ?? periodStart;
      let totalNet = 0n;
      const blockers: { employeeCode: string; code: string; message: string }[] = [];
      const warnings: { employeeCode: string; code: string; message: string }[] = [];
      for (const row of stmts.rows) {
        totalNet += BigInt(row.net_paisa);
        const result = (row.result ?? {}) as Record<string, unknown>;
        const exceptions = Array.isArray(result['exceptions'])
          ? (result['exceptions'] as Array<Record<string, unknown>>)
          : [];
        for (const ex of exceptions) {
          const item = {
            employeeCode: String(result['employeeCode'] ?? ''),
            code: String(ex['code'] ?? ''),
            message: String(ex['message'] ?? ''),
          };
          if (ex['severity'] === 'BLOCKER') blockers.push(item);
          else if (ex['severity'] === 'WARNING') warnings.push(item);
        }
      }
      if (blockers.length > 0) {
        throw new BadRequestException(
          `run has ${blockers.length} blocker exception(s); resolve before approval`,
        );
      }

      // O8 attendance lock gate — a company opt-in policy
      // (`requireLockedAttendance` in the payroll policy). Off by default so
      // tenants that do not lock attendance are unaffected. When on, every
      // in-service employee-day of this run's employees in its period must
      // carry a locked attendance row.
      if (periodStart) {
        const policy = await loadTenantPolicyForDate(client, context.tenantId, periodStart);
        if (policy.requireLockedAttendance === true && employeeIds.length > 0) {
          const unlocked = await client.query<{ c: number }>(
            `SELECT count(*)::int AS c
               FROM employees e
               JOIN payroll_periods p
                 ON p.tenant_id = $1
                AND p.id = (SELECT period_id FROM payroll_runs WHERE tenant_id = $1 AND id = $2)
               CROSS JOIN LATERAL generate_series(
                 GREATEST(p.start_date, COALESCE(e.date_of_joining, p.start_date)),
                 LEAST(p.end_date, COALESCE(e.date_of_exit, p.end_date)),
                 '1 day'::interval
               ) AS gs(d)
              WHERE e.tenant_id = $1 AND e.id = ANY($3::uuid[])
                AND NOT EXISTS (
                  SELECT 1 FROM attendance_days a
                   WHERE a.tenant_id = e.tenant_id AND a.employee_id = e.id
                     AND a.day_date = gs.d::date AND a.locked_at IS NOT NULL
                )`,
            [context.tenantId, runId, employeeIds],
          );
          const unlockedDays = unlocked.rows[0]?.c ?? 0;
          if (unlockedDays > 0) {
            throw new BadRequestException(
              `attendance is not locked for this period: ${unlockedDays} in-service employee-day(s) are not locked; ` +
                `lock attendance (POST /v1/attendance/lock) before approving payroll`,
            );
          }
        }
      }
      // A warning does not stop the payroll, but the approver has to have SEEN
      // it: the acknowledgement is what the audit log keeps.
      if (warnings.length > 0) {
        const acknowledged = new Set((acknowledgedWarnings ?? []).map((code) => String(code)));
        const missing = [...new Set(warnings.map((w) => w.code))].filter(
          (code) => !acknowledged.has(code),
        );
        if (missing.length > 0) {
          throw new BadRequestException(
            `run has ${missing.length} warning(s) to acknowledge before approval: ${missing.join(', ')}`,
          );
        }
      }
      if (totalNet < 0n) {
        throw new BadRequestException('run has a negative net pay and cannot be approved');
      }
      // Record loan recoveries in the append-only per-instalment ledger in the
      // SAME transaction as approval. Allocating the actual deducted LOAN_EMI
      // line amount across due, unpaid instalments (oldest due date first)
      // makes recovery exactly-once and partial-aware: a short deduction leaves
      // recovered_paisa < total_paisa (deducted stays false) so the balance is
      // collected next run, and full recovery bridges deducted/deducted_run_id
      // through the 0094 trigger. The old month-equality UPDATE marked every
      // instalment of the month fully deducted regardless of what was paid (F-42).
      if (periodEnd && employeeIds.length > 0) {
        const loanLines = await client.query<{ employee_id: string; amount_paisa: string }>(
          `SELECT employee_id, amount_paisa::text AS amount_paisa
             FROM payroll_lines
            WHERE tenant_id = $1 AND run_id = $2
              AND kind = 'DEDUCTION' AND component_code = 'LOAN_EMI'`,
          [context.tenantId, runId],
        );
        const dueInstalments = await client.query<{
          employee_id: string;
          id: string;
          total_paisa: string;
          recovered_paisa: string;
        }>(
          `SELECT l.employee_id, li.id, li.total_paisa::text AS total_paisa,
                  COALESCE(li.recovered_paisa, 0)::text AS recovered_paisa
             FROM employee_loan_instalments li
             JOIN employee_loans l
               ON l.tenant_id = li.tenant_id AND l.id = li.loan_id
            WHERE l.tenant_id = $1
              AND l.employee_id = ANY($2::uuid[])
              AND l.status = 'ACTIVE'
              AND li.deducted = false
              AND COALESCE(li.recovered_paisa, 0) < li.total_paisa
              AND li.due_date <= $3::date
            ORDER BY l.employee_id, li.due_date, li.id`,
          [context.tenantId, employeeIds, periodEnd],
        );
        const byEmployee = new Map<string, { id: string; remaining: bigint }[]>();
        for (const row of dueInstalments.rows) {
          const remaining = BigInt(row.total_paisa) - BigInt(row.recovered_paisa);
          if (remaining <= 0n) continue;
          const list = byEmployee.get(row.employee_id) ?? [];
          list.push({ id: row.id, remaining });
          byEmployee.set(row.employee_id, list);
        }
        for (const line of loanLines.rows) {
          let left = BigInt(line.amount_paisa);
          const queue = byEmployee.get(line.employee_id) ?? [];
          for (const inst of queue) {
            if (left <= 0n) break;
            if (inst.remaining <= 0n) continue;
            const take = left < inst.remaining ? left : inst.remaining;
            inst.remaining -= take;
            left -= take;
            await client.query(
              `INSERT INTO loan_instalment_recoveries
                 (tenant_id, employee_id, instalment_id, run_id, recovered_paisa)
               VALUES ($1, $2, $3, $4, $5)
               ON CONFLICT (tenant_id, run_id, instalment_id) DO NOTHING`,
              [context.tenantId, line.employee_id, inst.id, runId, take.toString()],
            );
          }
        }
      }
      await client.query(
        `UPDATE payroll_runs
            SET status = 'APPROVED', approved_by = $3, approved_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId, context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'payroll.run.approved',
        entity: 'payroll_run',
        entityId: runId,
        after: { acknowledgedWarnings: acknowledgedWarnings ?? [], warnings },
      });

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
      const pfTopUp = BigInt(run.pf_admin_top_up_paisa ?? '0');
      const lwfTopUp = BigInt(run.lwf_employer_min_top_up_paisa ?? '0');
      return {
        runId,
        status: 'APPROVED',
        engineVersion: run.engine_version,
        runHash: run.snapshot_hash ?? '',
        totalGrossPaise: String(totalsRow.gross),
        totalDeductionsPaise: String(totalsRow.deductions),
        totalNetPaise: String(totalsRow.net),
        totalEmployerPaise: (BigInt(totalsRow.employer) + pfTopUp + lwfTopUp).toString(),
        pfAdminTopUpPaise: pfTopUp.toString(),
        lwfEmployerMinTopUpPaise: lwfTopUp.toString(),
        employeeCount: Number(totalsRow.count),
        blockers: [],
        warnings: [],
      };
    });
  }

  /**
   * List the tenant's runs, newest first, with their totals.
   *
   * The totals come from the statements (the money rows), never from a cached
   * column ? a run's numbers are whatever its statements say.
   */
  async listRuns(
    context: TenantContext,
    filters: { year?: number; month?: number; status?: string } = {},
  ): Promise<RunSummary[]> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const conditions: string[] = ['r.tenant_id = $1'];
      const params: unknown[] = [context.tenantId];
      if (filters.year !== undefined) {
        params.push(filters.year);
        conditions.push(`p.year = $${params.length}`);
      }
      if (filters.month !== undefined) {
        params.push(filters.month);
        conditions.push(`p.month = $${params.length}`);
      }
      if (filters.status !== undefined) {
        params.push(filters.status);
        conditions.push(`r.status = $${params.length}`);
      }
      if (context.entityIds) {
        params.push(context.entityIds);
        conditions.push(`r.entity_id = ANY($${params.length}::uuid[])`);
      }
      const { rows } = await client.query<{
        id: string;
        status: string;
        run_kind: string;
        failure_reason: string | null;
        engine_version: string;
        snapshot_hash: string | null;
        created_at: Date;
        year: number;
        month: number;
        gross: string;
        deductions: string;
        net: string;
        employer: string;
        count: string;
        pf_admin_top_up_paisa: string;
        lwf_employer_min_top_up_paisa: string;
      }>(
        `SELECT r.id, r.status, r.run_kind, r.failure_reason, r.engine_version, r.snapshot_hash, r.created_at,
                p.year, p.month,
                coalesce(sum(s.gross_paisa), 0) AS gross,
                coalesce(sum(s.deductions_paisa), 0) AS deductions,
                coalesce(sum(s.net_paisa), 0) AS net,
                coalesce(sum(s.employer_cost_paisa), 0) AS employer,
                count(s.id) AS count,
                coalesce(r.pf_admin_top_up_paisa, 0) AS pf_admin_top_up_paisa,
                coalesce(r.lwf_employer_min_top_up_paisa, 0) AS lwf_employer_min_top_up_paisa
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
           LEFT JOIN payroll_statements s ON s.tenant_id = r.tenant_id AND s.run_id = r.id
          WHERE ${conditions.join(' AND ')}
          GROUP BY r.id, r.status, r.run_kind, r.failure_reason, r.engine_version, r.snapshot_hash, r.created_at, p.year, p.month
          ORDER BY r.created_at DESC
          LIMIT 200`,
        params,
      );
      return rows.map((row) => {
        const pfTopUp = BigInt(row.pf_admin_top_up_paisa ?? '0');
        const lwfTopUp = BigInt(row.lwf_employer_min_top_up_paisa ?? '0');
        return {
          runId: row.id,
          status: row.status,
          runKind: row.run_kind,
          /**
           * WHY it failed, and WHEN it started.
           *
           * The list is where a manager looks for the run that needs
           * attention, so the reason and the clock belong here and not only
           * on the run's own page: a failed row that does not say why is a
           * row a manager has to open to learn what to do.
           */
          failureReason: row.failure_reason ?? null,
          createdAt:
            row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
          engineVersion: row.engine_version,
          runHash: row.snapshot_hash ?? '',
          periodYear: row.year,
          periodMonth: row.month,
          totalGrossPaise: String(row.gross),
          totalDeductionsPaise: String(row.deductions),
          totalNetPaise: String(row.net),
          totalEmployerPaise: (BigInt(row.employer) + pfTopUp + lwfTopUp).toString(),
          pfAdminTopUpPaise: pfTopUp.toString(),
          lwfEmployerMinTopUpPaise: lwfTopUp.toString(),
          employeeCount: Number(row.count),
          blockers: [],
          warnings: [],
        };
      });
    });
  }

  /**
   * Read a run with its money lines and per-employee results.
   *
   * The run header comes back in the SAME shape as the run list (runId,
   * engineVersion, totals), because a screen must not have to translate
   * between two versions of the same thing. The per-employee results are
   * rebuilt from the stored engine result, so what a manager sees is exactly
   * what was computed — including the trace behind every line.
   */
  async getRun(
    context: TenantContext,
    runId: string,
  ): Promise<{ run: unknown; results: unknown[]; lines: unknown[]; statements: unknown[] }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{
        id: string;
        status: string;
        run_kind: string;
        engine_version: string;
        snapshot_hash: string | null;
        created_by: string | null;
        created_at: Date;
        failure_reason: string | null;
        total_employee_count: number;
        computed_employee_count: number;
        entity_id: string;
        pf_admin_top_up_paisa: string;
        lwf_employer_min_top_up_paisa: string;
        period_start: string;
        period_end: string;
      }>(
        `SELECT r.id, r.status, r.run_kind, r.engine_version, r.snapshot_hash, r.created_by, r.created_at,
                r.failure_reason,
                r.total_employee_count, r.computed_employee_count, r.entity_id,
                coalesce(r.pf_admin_top_up_paisa, 0) AS pf_admin_top_up_paisa,
                coalesce(r.lwf_employer_min_top_up_paisa, 0) AS lwf_employer_min_top_up_paisa,
                p.start_date::text AS period_start,
                p.end_date::text AS period_end
           FROM payroll_runs r
           JOIN payroll_periods p ON p.tenant_id = r.tenant_id AND p.id = r.period_id
          WHERE r.tenant_id = $1 AND r.id = $2`,
        [context.tenantId, runId],
      );
      if (run.rows.length === 0) throw new NotFoundException('payroll run not found');
      if (context.entityIds && !context.entityIds.includes(run.rows[0]!.entity_id)) {
        await this.auditRefusal(context, 'run.read', runId);
        throw new ForbiddenException('forbidden');
      }

      const statements = await client.query<{
        employee_id: string;
        gross_paisa: string;
        deductions_paisa: string;
        net_paisa: string;
        employer_cost_paisa: string;
        output_hash: string;
        result: Record<string, unknown> | null;
      }>(
        `SELECT employee_id, gross_paisa, deductions_paisa, net_paisa, employer_cost_paisa,
                output_hash, result
           FROM payroll_statements WHERE tenant_id = $1 AND run_id = $2
          ORDER BY employee_id`,
        [context.tenantId, runId],
      );

      const lines = await client.query(
        `SELECT employee_id, component_code,
                CASE kind WHEN 'INFO' THEN 'INFORMATIONAL' ELSE kind END AS kind,
                amount_paisa, seq, trace
           FROM payroll_lines WHERE tenant_id = $1 AND run_id = $2
          ORDER BY employee_id, seq`,
        [context.tenantId, runId],
      );

      // The employee's NAME, so a screen can show a name where it says "Name".
      // It was never sent, so the run table printed the employee CODE in both
      // the Code and the Name column.
      const employeeIds = [...new Set(statements.rows.map((r) => r.employee_id))];
      const employeeNames = new Map<string, string>();
      if (employeeIds.length > 0) {
        const named = await client.query<{ id: string; full_name: string }>(
          `SELECT id, full_name FROM employees
            WHERE tenant_id = $1 AND id = ANY($2::uuid[])`,
          [context.tenantId, employeeIds],
        );
        for (const row of named.rows) employeeNames.set(row.id, row.full_name);
      }

      const results = statements.rows.map((row) => {
        // The stored result is the engine's own output (bigints serialised as
        // strings). Older rows may predate it — fall back to the statement.
        const stored = (row.result ?? {}) as Record<string, unknown>;
        const storedLines = Array.isArray(stored['lines']) ? (stored['lines'] as unknown[]) : [];
        return {
          employeeId: row.employee_id,
          employeeCode: (stored['employeeCode'] as string) ?? '',
          fullName: employeeNames.get(row.employee_id) ?? '',
          lines: storedLines,
          grossPaise: String(stored['grossPaise'] ?? row.gross_paisa),
          employeeDeductionsPaise: String(
            stored['employeeDeductionsPaise'] ?? row.deductions_paisa,
          ),
          netPaise: String(stored['netPaise'] ?? row.net_paisa),
          employerContributionsPaise: String(
            stored['employerContributionsPaise'] ?? row.employer_cost_paisa,
          ),
          lopImpactPaise: String(stored['lopImpactPaise'] ?? '0'),
          payableDays: String(stored['payableDays'] ?? ''),
          lopDays: String(stored['lopDays'] ?? ''),
          factor: String(stored['factor'] ?? ''),
          statutoryWagesPaise: String(stored['statutoryWagesPaise'] ?? '0'),
          paymentWagesPaise: String(stored['paymentWagesPaise'] ?? '0'),
          wageAddBackPaise: String(stored['wageAddBackPaise'] ?? '0'),
          rulePackVersions: stored['rulePackVersions'] ?? {},
          engineVersion: (stored['engineVersion'] as string) ?? run.rows[0]!.engine_version,
          inputHash: String(stored['inputHash'] ?? ''),
          outputHash: String(stored['outputHash'] ?? row.output_hash),
          exceptions: stored['exceptions'] ?? [],
        };
      });

      const pfTopUp = BigInt(run.rows[0]!.pf_admin_top_up_paisa ?? '0');
      const lwfTopUp = BigInt(run.rows[0]!.lwf_employer_min_top_up_paisa ?? '0');

      // The tax year of the run, and the TDS statement it is filed under. The
      // form and the section follow the financial year of the period the run
      // pays: Form 24Q / section 192 for FY 2025-26 and earlier, Form 138 /
      // section 392(1) of the Income-tax Act 2025 from FY 2026-27. The rule
      // lives in the exports module, so the screen and the file agree.
      const period = {
        periodStart: run.rows[0]!.period_start,
        periodEnd: run.rows[0]!.period_end,
      };
      const financialYear = financialYearOf(period.periodStart);
      const tdsForm = tdsFormForPeriod(period);

      const summary: RunSummary = {
        runId: run.rows[0]!.id,
        status: run.rows[0]!.status,
        runKind: run.rows[0]!.run_kind,
        // Why it failed, and when it started. The LIST already returned both;
        // the DETAIL did not, so the run page said "The API returned no reason"
        // while the dashboard - reading the same database - showed the reason
        // in full. A screen that says "no reason" when a reason exists is worse
        // than one that shows nothing: it tells the operator to go and read the
        // server logs for something the product already knows.
        failureReason: run.rows[0]!.failure_reason ?? null,
        createdAt: run.rows[0]!.created_at?.toISOString?.() ?? undefined,
        engineVersion: run.rows[0]!.engine_version,
        runHash: run.rows[0]!.snapshot_hash ?? '',
        financialYear,
        periodYear: Number(period.periodStart.slice(0, 4)),
        periodMonth: Number(period.periodStart.slice(5, 7)),
        tdsForm: {
          form: tdsForm.form,
          label: tdsForm.label,
          section: tdsForm.section,
          financialYear: tdsForm.financialYear,
        },
        totalGrossPaise: statements.rows.reduce(
          (total, row) => (total + BigInt(row.gross_paisa)) as bigint,
          0n,
        ).toString(),
        totalDeductionsPaise: statements.rows.reduce(
          (total, row) => (total + BigInt(row.deductions_paisa)) as bigint,
          0n,
        ).toString(),
        totalNetPaise: statements.rows.reduce(
          (total, row) => (total + BigInt(row.net_paisa)) as bigint,
          0n,
        ).toString(),
        // The employer's cost: the per-employee contributions PLUS the
        // establishment-level minimums, which belong to the establishment and
        // to no single employee.
        totalEmployerPaise: (
          statements.rows.reduce(
            (total, row) => (total + BigInt(row.employer_cost_paisa)) as bigint,
            0n,
          ) +
          pfTopUp +
          lwfTopUp
        ).toString(),
        pfAdminTopUpPaise: pfTopUp.toString(),
        lwfEmployerMinTopUpPaise: lwfTopUp.toString(),
        employeeCount: statements.rows.length,
        employeesDone: run.rows[0]!.computed_employee_count || statements.rows.length,
        employeesTotal: run.rows[0]!.total_employee_count || statements.rows.length,
        progress: {
          done: run.rows[0]!.computed_employee_count || statements.rows.length,
          total: run.rows[0]!.total_employee_count || statements.rows.length,
        },
        // The summary must carry the same exceptions the approval gate reads.
        // An empty list here would tell the approver "no warnings" while the
        // server refuses the approval for exactly that warning.
        blockers: this.collectExceptions(statements.rows, 'BLOCKER'),
        warnings: this.collectExceptions(statements.rows, 'WARNING'),
      };

      return {
        run: summary,
        results,
        lines: lines.rows,
        statements: statements.rows.map((row) => ({
          employee_id: row.employee_id,
          gross_paisa: row.gross_paisa,
          deductions_paisa: row.deductions_paisa,
          net_paisa: row.net_paisa,
          output_hash: row.output_hash,
        })),
      };
    });
  }

  /** Per-employee, per-component variance vs the previous run for the same entity. */
  async getVariance(
    context: TenantContext,
    runId: string,
  ): Promise<{ runId: string; previousRunId: string | null; rows: unknown[]; totals: { currentPaise: string; previousPaise: string; deltaPaise: string } }> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{ id: string; entity_id: string; created_at: Date }>(
        `SELECT id, entity_id, created_at FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId],
      );
      if (run.rows.length === 0) throw new NotFoundException('payroll run not found');
      if (context.entityIds && !context.entityIds.includes(run.rows[0]!.entity_id)) {
        await this.auditRefusal(context, 'run.variance', runId);
        throw new ForbiddenException('forbidden');
      }
      const entityId = run.rows[0]!.entity_id;
      const createdAt = run.rows[0]!.created_at;

      // previous run: same entity, completed, created before this one.
      const prev = await client.query<{ id: string }>(
        `SELECT id FROM payroll_runs
          WHERE tenant_id = $1 AND entity_id = $2 AND id <> $3
            AND status IN ('COMPUTED','PENDING_APPROVAL','APPROVED','LOCKED')
            AND (created_at < $4 OR (created_at = $4 AND id < $3))
          ORDER BY created_at DESC, id DESC
          LIMIT 1`,
        [context.tenantId, entityId, runId, createdAt],
      );
      const previousRunId = prev.rows[0]?.id ?? null;
      if (!previousRunId) {
        return { runId, previousRunId: null, rows: [], totals: { currentPaise: '0', previousPaise: '0', deltaPaise: '0' } };
      }

      // current lines grouped
      const curLines = await client.query<{ employee_id: string; component_code: string; amount_paisa: string }>(
        `SELECT employee_id, component_code, amount_paisa FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2`,
        [context.tenantId, runId],
      );
      const prevLines = await client.query<{ employee_id: string; component_code: string; amount_paisa: string }>(
        `SELECT employee_id, component_code, amount_paisa FROM payroll_lines WHERE tenant_id=$1 AND run_id=$2`,
        [context.tenantId, previousRunId],
      );

      const curMap = new Map<string, bigint>();
      const prevMap = new Map<string, bigint>();
      for (const l of curLines.rows) curMap.set(`${l.employee_id}|${l.component_code}`, (curMap.get(`${l.employee_id}|${l.component_code}`) ?? 0n) + BigInt(l.amount_paisa));
      for (const l of prevLines.rows) prevMap.set(`${l.employee_id}|${l.component_code}`, (prevMap.get(`${l.employee_id}|${l.component_code}`) ?? 0n) + BigInt(l.amount_paisa));

      const keys = new Set<string>([...curMap.keys(), ...prevMap.keys()]);
      // employee info
      const empIds = [...new Set([...keys].map((k) => k.split('|')[0]!))];
      const empInfo = await client.query<{ id: string; employee_code: string; full_name: string }>(
        `SELECT id, employee_code, full_name FROM employees WHERE tenant_id=$1 AND id = ANY($2::uuid[])`,
        [context.tenantId, empIds],
      );
      const empMap = new Map(empInfo.rows.map((e) => [e.id, e]));

      // existing classifications
      const existing = await client.query<{ employee_id: string; component_code: string; classification: string | null; note: string | null }>(
        `SELECT employee_id, component_code, classification, note FROM payroll_run_variance
          WHERE tenant_id=$1 AND run_id=$2 AND previous_run_id=$3`,
        [context.tenantId, runId, previousRunId],
      );
      const classMap = new Map(existing.rows.map((r) => [`${r.employee_id}|${r.component_code}`, r]));

      const rows: any[] = [];
      let totalCur = 0n;
      let totalPrev = 0n;
      let totalDelta = 0n;

      for (const key of [...keys].sort()) {
        const [empId, comp] = key.split('|');
        const c = curMap.get(key) ?? 0n;
        const p = prevMap.get(key) ?? 0n;
        const d = c - p;
        const info = empMap.get(empId!);
        const cls = classMap.get(key);
        rows.push({
          employeeId: empId,
          employeeCode: info?.employee_code ?? '',
          fullName: info?.full_name ?? '',
          componentCode: comp,
          currentPaise: c.toString(),
          previousPaise: p.toString(),
          deltaPaise: d.toString(),
          classification: cls?.classification ?? null,
          note: cls?.note ?? null,
        });
        totalCur += c;
        totalPrev += p;
        totalDelta += d;
      }

      // Materialise the variance in ONE statement. A 200-employee run with 15
      // components is 3,000 rows: one INSERT per row cost 3,000 round trips
      // inside a single transaction and measured 3.3-4.1 s at pilot scale.
      //
      // DO NOTHING, not DO UPDATE: the money columns are immutable by trigger,
      // and payroll_lines is insert-only, so the first materialisation of a
      // (run, previous run, employee, component) is authoritative. Re-reading
      // must never try to change a recorded amount.
      if (rows.length > 0) {
        await client.query(
          `INSERT INTO payroll_run_variance
             (tenant_id, run_id, previous_run_id, employee_id, component_code,
              current_paise, previous_paise, delta_paise)
           SELECT $1, $2, $3, e, c, cur, prev, cur - prev
             FROM unnest($4::uuid[], $5::text[], $6::bigint[], $7::bigint[])
                  AS t(e, c, cur, prev)
           ON CONFLICT (tenant_id, run_id, previous_run_id, employee_id, component_code)
           DO NOTHING`,
          [
            context.tenantId,
            runId,
            previousRunId,
            rows.map((r) => r.employeeId),
            rows.map((r) => r.componentCode),
            rows.map((r) => r.currentPaise),
            rows.map((r) => r.previousPaise),
          ],
        );
      }

      return {
        runId,
        previousRunId,
        rows,
        totals: { currentPaise: totalCur.toString(), previousPaise: totalPrev.toString(), deltaPaise: totalDelta.toString() },
      };
    });
  }

  async classifyVariance(
    context: TenantContext,
    runId: string,
    employeeId: string,
    componentCode: string,
    body: { classification: string; note: string },
  ): Promise<unknown> {
    if (!['DATA', 'RULE', 'BUG'].includes(body?.classification)) {
      throw new BadRequestException('invalid classification');
    }
    if (typeof body?.note !== 'string' || body.note.trim().length === 0) {
      throw new BadRequestException('note is required');
    }
    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{ entity_id: string }>(
        `SELECT entity_id FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, runId],
      );
      if (run.rows.length === 0) throw new NotFoundException('payroll run not found');
      if (context.entityIds && !context.entityIds.includes(run.rows[0]!.entity_id)) {
        await this.auditRefusal(context, 'run.variance.classify', runId);
        throw new ForbiddenException('forbidden');
      }
      // find previous run id
      const cur = await client.query<{ created_at: Date; entity_id: string }>(
        `SELECT created_at, entity_id FROM payroll_runs WHERE tenant_id=$1 AND id=$2`,
        [context.tenantId, runId],
      );
      const prev = await client.query<{ id: string }>(
        `SELECT id FROM payroll_runs
          WHERE tenant_id=$1 AND entity_id=$2 AND id<>$3
            AND status IN ('COMPUTED','PENDING_APPROVAL','APPROVED','LOCKED')
            AND (created_at < $4 OR (created_at = $4 AND id < $3))
          ORDER BY created_at DESC, id DESC LIMIT 1`,
        [context.tenantId, cur.rows[0]!.entity_id, runId, cur.rows[0]!.created_at],
      );
      const previousRunId = prev.rows[0]?.id;
      if (!previousRunId) throw new NotFoundException('no previous run');

      const r = await client.query(
        `UPDATE payroll_run_variance
            SET classification=$3, note=$4
          WHERE tenant_id=$1 AND run_id=$2 AND previous_run_id=$5 AND employee_id=$6 AND component_code=$7
          RETURNING id, classification, note`,
        [context.tenantId, runId, body.classification, body.note.trim(), previousRunId, employeeId, componentCode],
      );
      // if no row, insert unclassified? Actually insert with amounts 0? Better: if not exists, insert placeholder with 0s? 
      if (r.rows.length === 0) {
        // ensure row exists
        const ins = await client.query(
          `INSERT INTO payroll_run_variance (tenant_id, run_id, previous_run_id, employee_id, component_code, current_paise, previous_paise, delta_paise, classification, note)
           VALUES ($1,$2,$3,$4,$5,0,0,0,$6,$7)
           ON CONFLICT (tenant_id, run_id, previous_run_id, employee_id, component_code)
           DO UPDATE SET classification=EXCLUDED.classification, note=EXCLUDED.note
           RETURNING id, classification, note`,
          [context.tenantId, runId, previousRunId, employeeId, componentCode, body.classification, body.note.trim()],
        );
        await writeAuditLog(client, {
          tenantId: context.tenantId, actorId: context.userId, action: 'payroll.run.variance.classified',
          entity: 'payroll_run_variance', entityId: ins.rows[0].id,
          after: { runId, employeeId, componentCode, classification: body.classification },
        });
        return ins.rows[0];
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId, actorId: context.userId, action: 'payroll.run.variance.classified',
        entity: 'payroll_run_variance', entityId: r.rows[0].id,
        after: { runId, employeeId, componentCode, classification: body.classification },
      });
      return r.rows[0];
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  /**
   * The legal entity the run is for — and the authorisation that goes with it.
   *
   * The scope check happens BEFORE anything is looked up or written, and in a
   * transaction of its own so that the refusal is recorded in the audit trail
   * (a refusal inside the run's transaction would be rolled back with it).
   *
   * THE ORDER MATTERS. The idempotent replay used to come first, so a caller
   * who was bound to one legal entity asked for another one and was handed
   * the first entity's run with a 201 — the 403 branch was dead code on the
   * replay path. Authorisation is settled first, and only then may a request
   * be recognised as a replay.
   */
  private async authoriseEntity(
    context: TenantContext,
    request: PayrollRequest,
    action: string,
  ): Promise<string> {
    const entityId = await this.db.withTenant(context.tenantId, async (client) =>
      request.entityId ?? (await this.defaultEntity(client, context.tenantId)),
    );
    if (context.entityIds && !context.entityIds.includes(entityId)) {
      await this.auditRefusal(context, action, entityId);
      throw new ForbiddenException('forbidden');
    }
    return entityId;
  }

  /**
   * The employees the request names, in a canonical order.
   *
   * This list is hashed into the idempotency key, so it must not depend on
   * the order the caller happened to send: the same employees in a different
   * order are the SAME request and must replay the original run. The list is
   * not de-duplicated on purpose — a request that names an employee twice is
   * not the same request as one that names them once.
   */
  private async resolveEmployeeIds(
    context: TenantContext,
    request: PayrollRequest,
  ): Promise<string[]> {
    if (request.snapshots && request.snapshots.length > 0) {
      return request.snapshots.map((snapshot) => snapshot.employeeId).sort();
    }
    const ids =
      request.employeeIds && request.employeeIds.length > 0
        ? request.employeeIds
        : await this.allActiveEmployeeIds(context.tenantId);
    return [...ids].sort();
  }

  /**
   * The idempotency key of a payroll run.
   *
   * It identifies the REQUEST, not the caller's spelling of it:
   *
   *   • the EMPLOYEE LIST is sorted, so the same employees in a different
   *     order replay the original run instead of colliding with the unique
   *     index (which answered 409 with a raw database error);
   *   • the LEGAL ENTITY is part of it: a run for the tenant's second legal
   *     entity is not the run of the first one. Without the entity in the
   *     key the second entity was NEVER paid — the replay handed back the
   *     first entity's run;
   *   • the RUN KIND is part of it: an ARREARS run is not the REGULAR run of
   *     the same period. Without the kind in the key the arrears were never
   *     computed and never paid, and the caller was told a run existed;
   *   • the tenant, the period, the effective policy and the rule-pack
   *     versions are part of it, because a different law or a different
   *     policy is a different payroll.
   */
  private runRequestHash(
    context: TenantContext,
    request: PayrollRequest,
    employeeIds: string[],
    entityId: string,
    packs: readonly RulePack[],
  ): string {
    const canonical: Record<string, unknown> = {
      tenantId: context.tenantId,
      period: {
        periodStart: request.period.periodStart,
        periodEnd: request.period.periodEnd,
        financialYear: request.period.financialYear ?? null,
      },
      entityId,
      employeeIds: [...employeeIds].sort(),
      policy: this.effectivePolicy(request),
      packs: packs.map((pack) => `${pack.code}@${pack.version}`).sort(),
      runKind: request.runKind ?? 'REGULAR',
    };
    // Only present when a settlement decision is supplied, so the request
    // hash of an ordinary monthly run is byte-for-byte what it was before.
    if (request.settlementInputs && request.settlementInputs.length > 0) {
      canonical['settlementInputs'] = request.settlementInputs
        .map((entry) => ({
          employeeId: entry.employeeId,
          noticePayDays: entry.noticePayDays ?? null,
          leaveEncashmentDays: entry.leaveEncashmentDays ?? null,
        }))
        .sort((a, b) => a.employeeId.localeCompare(b.employeeId));
    }
    return createHash('sha256').update(canonicalize(canonical)).digest('hex');
  }

  /**
   * Merge the company's effective-dated policy (`tenant_settings`) into the
   * request's explicit overrides, so every reader downstream - buildInputs,
   * runRequestHash, and the job payload the worker receives - sees ONE
   * policy object.
   */
  private async withTenantPolicy(
    context: TenantContext,
    request: PayrollRequest,
  ): Promise<PayrollRequest> {
    const stored = await this.db.withTenant(context.tenantId, (client) =>
      loadTenantPolicyForDate(client, context.tenantId, request.period.periodStart),
    );
    return {
      ...request,
      policy: { ...stored, ...(request.policy ?? {}) },
    };
  }

  /** The policy in force for a date: house defaults + stored company policy. */
  async getPayrollPolicy(context: TenantContext, onDate?: string): Promise<Record<string, unknown>> {
    const date = onDate ?? new Date().toISOString().slice(0, 10);
    // Calendar-valid (not regex-only): month 13 or Feb 29 in a non-leap year is
    // refused as 400 here rather than failing a SQL ::date cast as 500.
    requireDate(date, 'onDate');
    const stored = await this.db.withTenant(context.tenantId, (client) =>
      loadTenantPolicyForDate(client, context.tenantId, date),
    );
    const effective = { ...DEFAULT_POLICY, ...stored };
    return {
      onDate: date,
      stored,
      policy: effective,
      defaults: DEFAULT_POLICY,
    };
  }

  /** Save an effective-dated company policy (previous open row is closed). */
  async setPayrollPolicy(context: TenantContext, body: unknown): Promise<Record<string, unknown>> {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new BadRequestException('body must be an object');
    }
    const raw = body as Record<string, unknown>;
    const patch = readPolicyPatch(raw.policy ?? raw);
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException('policy must set at least one payroll policy field');
    }
    const validFrom =
      typeof raw.validFrom === 'string' && raw.validFrom.length > 0
        ? raw.validFrom
        : new Date().toISOString().slice(0, 10);
    await this.db.withTenant(context.tenantId, async (client) => {
      await saveTenantPolicy(client, context.tenantId, patch, validFrom, context.userId);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'tenant_settings.payroll_policy.saved',
        entity: 'tenant_settings',
        after: { validFrom, policy: patch },
      });
    });
    return { validFrom, policy: { ...DEFAULT_POLICY, ...patch } };
  }

  /** The policy the engine will actually apply: the house defaults plus the tenant's overrides. */
  private effectivePolicy(request: PayrollRequest): PayrollPolicy {
    return {
      ...DEFAULT_POLICY,
      ...(request.policy ?? {}),
    } as PayrollPolicy;
  }

  /**
   * The summary of a run that already exists: its header, its money lines and
   * the establishment-level minimums the employer still owes.
   *
   * The employer's cost is the per-employee contributions PLUS the
   * establishment minimums — the top-ups are employer money whether or not the
   * per-employee collection reached the floor, and they are not part of any
   * one employee's statement.
   */
  private async summariseRun(
    client: pg.PoolClient,
    tenantId: string,
    runId: string,
    fallbackEmployeeCount?: number,
  ): Promise<RunSummary> {
    const totals = await client.query<{
      status: string;
      failure_reason: string | null;
      created_at: Date | string | null;
      engine_version: string;
      snapshot_hash: string | null;
      total_employee_count: number | null;
      computed_employee_count: number | null;
      gross: string;
      deductions: string;
      net: string;
      employer: string;
      count: string;
      pf_admin_top_up_paisa: string;
      lwf_employer_min_top_up_paisa: string;
    }>(
      `SELECT r.status, r.failure_reason, r.created_at, r.engine_version, r.snapshot_hash, r.total_employee_count, r.computed_employee_count,
              coalesce(r.pf_admin_top_up_paisa, 0) AS pf_admin_top_up_paisa,
              coalesce(r.lwf_employer_min_top_up_paisa, 0) AS lwf_employer_min_top_up_paisa,
              coalesce(sum(s.gross_paisa),0) AS gross,
              coalesce(sum(s.deductions_paisa),0) AS deductions,
              coalesce(sum(s.net_paisa),0) AS net,
              coalesce(sum(s.employer_cost_paisa),0) AS employer,
              count(s.id) AS count
         FROM payroll_runs r
         LEFT JOIN payroll_statements s ON s.tenant_id=r.tenant_id AND s.run_id=r.id
        WHERE r.tenant_id=$1 AND r.id=$2
        GROUP BY r.status, r.failure_reason, r.created_at, r.engine_version, r.snapshot_hash, r.total_employee_count, r.computed_employee_count,
                 r.pf_admin_top_up_paisa, r.lwf_employer_min_top_up_paisa`,
      [tenantId, runId],
    );
    const t = totals.rows[0]!;
    const pfTopUp = BigInt(t.pf_admin_top_up_paisa ?? '0');
    const lwfTopUp = BigInt(t.lwf_employer_min_top_up_paisa ?? '0');
    const done = t.computed_employee_count ?? Number(t.count);
    const total = t.total_employee_count ?? fallbackEmployeeCount ?? Number(t.count);
    return {
      runId,
      status: t.status,
      failureReason: t.failure_reason ?? null,
      createdAt:
        t.created_at === null || t.created_at === undefined
          ? undefined
          : t.created_at instanceof Date
            ? t.created_at.toISOString()
            : String(t.created_at),
      engineVersion: t.engine_version,
      runHash: t.snapshot_hash ?? '',
      totalGrossPaise: String(t.gross),
      totalDeductionsPaise: String(t.deductions),
      totalNetPaise: String(t.net),
      totalEmployerPaise: (BigInt(t.employer) + pfTopUp + lwfTopUp).toString(),
      pfAdminTopUpPaise: pfTopUp.toString(),
      lwfEmployerMinTopUpPaise: lwfTopUp.toString(),
      employeeCount: Number(t.count),
      employeesDone: done,
      employeesTotal: total,
      progress: { done, total },
      blockers: [],
      warnings: [],
    };
  }

  /**
   * The exceptions of a set of statements, split by severity.
   *
   * The run summary and the approval gate must agree on this list, so both
   * read it from here: a summary that says "no warnings" while the server
   * refuses the approval for exactly that warning is a lie to the approver.
   */
  private collectExceptions(
    rows: { result: Record<string, unknown> | null }[],
    severity: 'BLOCKER' | 'WARNING',
  ): { employeeCode: string; code: string; message: string }[] {
    const found: { employeeCode: string; code: string; message: string }[] = [];
    for (const row of rows) {
      const result = (row.result ?? {}) as Record<string, unknown>;
      const exceptions = Array.isArray(result['exceptions'])
        ? (result['exceptions'] as Array<Record<string, unknown>>)
        : [];
      for (const ex of exceptions) {
        if (ex['severity'] !== severity) continue;
        found.push({
          employeeCode: String(result['employeeCode'] ?? ''),
          code: String(ex['code'] ?? ''),
          message: String(ex['message'] ?? ''),
        });
      }
    }
    return found;
  }

  /**
   * Everything that reaches SQL is validated here. A bad UUID or date must be
   * a 400 with a clear message, never a 500 from Postgres.
   */
  private validateRequest(
    context: TenantContext,
    request: PayrollRequest,
    mode: 'preview' | 'run',
  ): void {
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
      if (request.runKind !== undefined && !RUN_KINDS.has(String(request.runKind))) {
        throw new ValidationError(
          'runKind must be one of REGULAR, OFF_CYCLE, ARREARS, SUPPLEMENTARY, SETTLEMENT, FINAL_SETTLEMENT, FULL_AND_FINAL, FNF, BONUS',
        );
      }
      if (request.employeeIds !== undefined) {
        requireUuidArray(request.employeeIds, 'employeeIds');
      }
      const settlementRun = isSettlementRunKind(request.runKind);
      if (
        settlementRun &&
        mode === 'run' &&
        (request.employeeIds === undefined || request.employeeIds.length === 0) &&
        (request.snapshots === undefined || request.snapshots.length === 0)
      ) {
        throw new ValidationError(
          'a settlement run must name the employees being settled (employeeIds); it never defaults to everyone on the payroll',
        );
      }
      if (request.settlementInputs !== undefined) {
        if (!settlementRun) {
          throw new ValidationError('settlementInputs is only valid for a settlement run kind');
        }
        if (request.snapshots !== undefined && request.snapshots.length > 0) {
          throw new ValidationError('settlementInputs cannot be combined with inline snapshots');
        }
        if (!Array.isArray(request.settlementInputs)) {
          throw new ValidationError('settlementInputs must be an array');
        }
        if (request.settlementInputs.length > 5000) {
          throw new ValidationError('settlementInputs is limited to 5000 entries per request');
        }
        const seen = new Set<string>();
        for (const entry of request.settlementInputs) {
          if (
            entry === null ||
            typeof entry !== 'object' ||
            Array.isArray(entry) ||
            !isUuid((entry as SettlementInput).employeeId)
          ) {
            throw new ValidationError('every settlementInputs entry needs a uuid employeeId');
          }
          const item = entry as SettlementInput;
          if (seen.has(item.employeeId)) {
            throw new ValidationError('settlementInputs names an employee more than once');
          }
          seen.add(item.employeeId);
          if (item.noticePayDays !== undefined && item.noticePayDays !== null && !isDayQuantity(item.noticePayDays)) {
            throw new ValidationError(
              'settlementInputs.noticePayDays must be a number from 0 to 1000 with at most two decimals, or null',
            );
          }
          if (
            item.leaveEncashmentDays !== undefined &&
            item.leaveEncashmentDays !== null &&
            !isDayQuantity(item.leaveEncashmentDays)
          ) {
            throw new ValidationError(
              'settlementInputs.leaveEncashmentDays must be a number from 0 to 1000 with at most two decimals, or null',
            );
          }
        }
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
      // A preview must name its employees: it is a request a user waits on, and
      // it may be fired many times at once. Computing the whole company per
      // request is how the API ran out of memory under 300 concurrent users.
      if (mode === 'preview') {
        const count = request.employeeIds?.length ?? request.snapshots?.length ?? 0;
        if (count === 0) {
          throw new ValidationError(
            'a preview must name the employees to preview (up to 100); a full run is created with POST /v1/payroll/runs',
          );
        }
        if (count > 100) {
          throw new ValidationError('a preview is limited to 100 employees at a time');
        }
      }
      // Neither employeeIds nor snapshots means "everyone on the payroll for
      // this period" — the run resolves the active employees itself.
      if (request.employeeIds && request.employeeIds.length > 5000) {
        throw new ValidationError('a run is limited to 5000 employees at a time');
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
   * A settlement decision must belong to somebody in THIS run. An entry for an
   * employee outside the run would otherwise be silently ignored, and a
   * manager who recorded notice pay days for the wrong person would see a run
   * that looked complete with a warning on somebody else's payslip.
   */
  private assertSettlementInputsInRun(request: PayrollRequest, ids: readonly string[]): void {
    if (!request.settlementInputs || request.settlementInputs.length === 0) return;
    const inRun = new Set(ids);
    const unknown = request.settlementInputs.filter((entry) => !inRun.has(entry.employeeId));
    if (unknown.length > 0) {
      throw new BadRequestException(
        'settlementInputs names an employee who is not in this run',
      );
    }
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

  /**
   * Everyone who is on the payroll for this tenant: active employees, plus
   * those in their notice period (they are still paid for the month).
   */
  private async allActiveEmployeeIds(tenantId: string): Promise<string[]> {
    const rows = await this.db.withTenant(tenantId, async (client) => {
      const { rows: employees } = await client.query<{ id: string }>(
        `SELECT id FROM employees WHERE status IN ('ACTIVE', 'NOTICE') ORDER BY employee_code`,
      );
      return employees;
    });
    return rows.map((row) => row.id);
  }

  private async buildInputs(
    context: TenantContext,
    request: PayrollRequest,
    packs: readonly RulePack[],
  ): Promise<Parameters<typeof computePayrollRun>[0]> {
    const policy: PayrollPolicy = this.effectivePolicy(request);

    const snapshots: EmployeeSnapshot[] = [];
    if (request.snapshots && request.snapshots.length > 0) {
      snapshots.push(...request.snapshots);
    } else {
      // No explicit selection means "everyone on the payroll for this period" —
      // the same rule the worker applies. A payroll manager should not have to
      // tick 200 boxes to run the month. (A preview must name its employees —
      // see validateRequest — so this path is for real runs only.)
      const ids =
        request.employeeIds && request.employeeIds.length > 0
          ? request.employeeIds
          : await this.allActiveEmployeeIds(context.tenantId);
      if (ids.length === 0) {
        throw new BadRequestException(
          'no employees to pay — add employees for this tenant first',
        );
      }
      this.assertSettlementInputsInRun(request, ids);
      snapshots.push(
        ...(await this.db.withTenant(context.tenantId, (client) =>
          assembleSnapshots(client, ids, request.period, {
            runKind: request.runKind,
            settlement: isSettlementRunKind(request.runKind),
            settlementInputs: request.settlementInputs,
          }),
        )),
      );
    }

    return snapshots.map((snapshot) => ({
      snapshot,
      period: {
        periodStart: request.period.periodStart,
        periodEnd: request.period.periodEnd,
        financialYear: resolveFinancialYear(
          request.period.periodStart,
          request.period.financialYear,
        ),
      },
      policy,
      // The engine resolves law PER EMPLOYEE from this list (PF/ESI segments,
      // state PT/LWF). An empty list would mean "no law in force".
      rulePacks: packs,
      runKind: request.runKind,
    }));
  }

  /**
   * The period row a run belongs to, identified by `period_key` (start/end).
   *
   * WHY period_key FIRST
   *
   * A company's cycle can put two periods in one calendar month (a transition
   * period and the anchor period after it), so (year, month) is no longer an
   * identity. The period is looked up by its key, and a stored period is
   * IMMUTABLE: the request's dates never rewrite it.
   *
   * 0091 dropped the legacy UNIQUE (tenant_id, year, month), so a company whose
   * cycle produces two windows starting in one calendar month stores BOTH under
   * their own period_keys. A legacy row written without a period_key is adopted
   * ONLY when its exact start and end dates match.
   *
   * The SAME rule lives in apps/worker/src/main.ts: two writers, one rule.
   */
  private async resolvePeriod(
    client: pg.PoolClient,
    tenantId: string,
    request: PayrollRequest,
  ): Promise<string> {
    const { periodStart, periodEnd } = request.period;
    const periodKey = `${periodStart}/${periodEnd}`;
    const year = Number(periodStart.slice(0, 4));
    const month = Number(periodStart.slice(5, 7));

    // 1. The identity first: a period is its start/end, not its month.
    const byKey = await client.query<{ id: string }>(
      `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
      [tenantId, periodKey],
    );
    if (byKey.rows.length > 0) return byKey.rows[0]!.id;

    // 2. A legacy row written without a period_key: adopt it only when its
    //    exact date range IS this period (never by year/month alone).
    const legacyExact = await client.query<{ id: string }>(
      `SELECT id FROM payroll_periods
        WHERE tenant_id = $1 AND start_date = $2::date AND end_date = $3::date AND period_key IS NULL
        ORDER BY created_at
        LIMIT 1`,
      [tenantId, periodStart, periodEnd],
    );
    if (legacyExact.rows.length > 0) {
      await client.query(
        `UPDATE payroll_periods SET period_key = $3
          WHERE tenant_id = $1 AND id = $2 AND period_key IS NULL`,
        [tenantId, legacyExact.rows[0]!.id, periodKey],
      );
      return legacyExact.rows[0]!.id;
    }

    // 3. A genuinely new period must match the company's frame: the tenant
    //    calendar, OR an effective-dated payroll_cycles window (a transition
    //    period is a real window even when it is not a calendar month).
    const tenant = await client.query<{ payroll_calendar: PayrollCalendar }>(
      `SELECT payroll_calendar FROM tenants WHERE id = $1`,
      [tenantId],
    );
    const calendar = tenant.rows[0]?.payroll_calendar ?? {};
    const cycleWindow = await this.periodFromCycles(client, tenantId, request.period);
    const problem = periodProblem(calendar, request.period);
    if (problem && !cycleWindow) throw new BadRequestException(problem);

    // 4. Insert with its identity (ON CONFLICT on tenant_id + period_key from
    //    0088; never a rewrite of an existing period's dates).
    try {
      await client.query(
        `INSERT INTO payroll_periods
           (tenant_id, year, month, start_date, end_date, period_key, label, cycle_id)
         VALUES ($1, $2, $3, $4::date, $5::date, $6, $7, $8)
         ON CONFLICT (tenant_id, period_key) DO NOTHING`,
        [
          tenantId,
          year,
          month,
          periodStart,
          periodEnd,
          periodKey,
          cycleWindow?.label ?? null,
          cycleWindow?.cycleId ?? null,
        ],
      );
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new ConflictException(
          `payroll period ${periodStart}..${periodEnd} hit a concurrent unique-key write; ` +
            'retry to reuse the stored period',
        );
      }
      throw error;
    }
    const inserted = await client.query<{ id: string }>(
      `SELECT id FROM payroll_periods WHERE tenant_id = $1 AND period_key = $2`,
      [tenantId, periodKey],
    );
    if (inserted.rows.length === 0) {
      throw new ConflictException(
        `payroll period ${periodStart}..${periodEnd} could not be stored`,
      );
    }
    return inserted.rows[0]!.id;
  }

  /**
   * The window of the effective-dated payroll_cycles that exactly matches the
   * requested range, or null when the tenant has no cycle rows (the tenant
   * calendar is then the frame) or the range is not one of its windows.
   */
  private async periodFromCycles(
    client: pg.PoolClient,
    tenantId: string,
    requested: { periodStart: string; periodEnd: string },
  ): Promise<GeneratedPeriod | null> {
    const { rows } = await client.query<{
      id: string;
      cycle_kind: string;
      anchor_day: string | null;
      payroll_start_date: string | null;
      effective_from: string;
      effective_to: string | null;
    }>(
      `SELECT id, cycle_kind, anchor_day, payroll_start_date::text AS payroll_start_date,
              effective_from::text AS effective_from, effective_to::text AS effective_to
         FROM payroll_cycles
        WHERE tenant_id = $1
        ORDER BY effective_from`,
      [tenantId],
    );
    if (rows.length === 0) return null;
    const cycles: EffectiveCycle[] = rows.map((row) => ({
      id: row.id,
      cycleKind: row.cycle_kind === 'ANCHOR_DAY' ? 'ANCHOR_DAY' : 'CALENDAR_MONTH',
      anchorDay: row.anchor_day === null ? null : Number(row.anchor_day),
      effectiveFrom: row.effective_from,
      effectiveTo: row.effective_to,
    }));
    const payrollStartDate =
      rows.find((row) => row.payroll_start_date !== null)?.payroll_start_date ?? null;
    const windows = generatePeriods(cycles, {
      from: requested.periodStart,
      to: requested.periodEnd,
    }, payrollStartDate);
    return (
      windows.find(
        (window) =>
          window.periodStart === requested.periodStart && window.periodEnd === requested.periodEnd,
      ) ?? null
    );
  }

  private async auditRefusal(context: TenantContext, action: string, entityId: string): Promise<void> {
    try {
      await this.db.withTenant(context.tenantId, async (client) => {
        await writeAuditLog(client, {
          tenantId: context.tenantId, actorId: context.userId,
          action: 'ACCESS_DENIED:' + action, entity: 'payroll_run', entityId,
        });
      });
    } catch {
      // best effort
    }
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
