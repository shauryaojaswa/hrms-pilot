/**
 * Bank files = the disbursement saga.
 *
 *     generate ─▶ GENERATED ─send─▶ SENT ─confirm(credits)─▶ CONFIRMED
 *                                      └─returns──────────▶ RECONCILED
 *
 * Invariants enforced here (and cross-checked by disbursement-state.ts):
 *   • a batch is never created in a paid state;
 *   • confirm/return are rejected unless the batch is SENT;
 *   • a line is decided once (PENDING → CREDITED | RETURNED);
 *   • CONFIRMED is only reachable when EVERY line is CREDITED.
 *
 * The payroll run itself is not touched: per the ecosystem design the run stays
 * LOCKED and disbursement lives in its own tables. Nothing here ever marks a
 * run paid optimistically.
 *
 * Account numbers: read from employee_bank_accounts (ACTIVE + primary), used
 * only to build the file body, and stored/returned elsewhere exclusively masked.
 */
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { isUuid } from '../common/validation.js';
import { validateIfsc } from '../common/ifsc.js';
import { DatabaseService } from '../db/database.service.js';
import { FEATURE, tenantHasFeature } from '../common/feature-flags.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  BANK_FORMATS,
  buildBankFile,
  isBankFormat,
  maskAccountNumber,
  type BankFileLine,
  type BankFormat,
} from './index.js';
import {
  DisbursementTransitionError,
  assertBatchTransition,
  assertLineTransition,
  batchStatusAfterLineUpdate,
  type BatchStatus,
  type LineCounts,
  type LineStatus,
} from './disbursement-state.js';

export interface GenerateBankFileRequest {
  runId: string;
  format: BankFormat;
}

/**
 * THE answer for "this run and bank already has a live bank file".
 *
 * The same logical condition must not be answered two ways. Before this was
 * one message, the check path said the file exists and the constraint path
 * said `duplicate key value violates unique constraint
 * "disbursement_lines_obligation_uq"` - a 409 that named an internal index
 * and told the operator nothing about the payroll. Both paths now say this,
 * and the status is 400 either way.
 */
const BANK_FILE_EXISTS = 'a bank file already exists for this run and bank';

/**
 * The answer for "an earlier payment instruction for this run still has
 * unsettled lines".
 *
 * A different condition, and a different reason: the batch is gone but its
 * PENDING lines still occupy the payment-obligation index, so a new file
 * cannot be built for that run until the old one is resolved.
 */
const UNSETTLED_OBLIGATION =
  'a payment instruction for this run still has unsettled lines - the earlier bank file must be resolved before a new one can be built';

/**
 * The live key of a payment instruction.
 *
 * One live instruction per (run, bank). The tenant is part of the unique
 * index, so the key itself is the run and the bank.
 */
function liveKey(runId: string, bankCode: string): string {
  return `${runId}:${bankCode}`;
}

/** Did the database refuse the write because it would be a duplicate? */
function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === '23505'
  );
}

/**
 * The reason a duplicate write was refused.
 *
 * Which constraint refused it decides the reason, and the constraint name
 * never reaches the caller: the client is told what it cannot do and why.
 */
function duplicateReason(error: unknown): string {
  const constraint =
    typeof error === 'object' && error !== null
      ? String((error as { constraint?: string }).constraint ?? '')
      : '';
  if (constraint === 'disbursement_lines_obligation_uq') return UNSETTLED_OBLIGATION;
  return BANK_FILE_EXISTS;
}

export interface ConfirmBankFileRequest {
  bankReferences: { lineId: string; reference: string }[];
}

export interface ReturnBankLineRequest {
  lineId: string;
  reason: string;
}

interface PaymentRow {
  employee_id: string;
  net_paisa: string;
  employee_code: string;
  full_name: string;
  account_number: string | null;
  ifsc: string | null;
}

interface BatchRow {
  id: string;
  run_id: string;
  bank_code: string;
  format: string;
  status: string;
  generated_at: Date;
  sent_at: Date | null;
  confirmed_at: Date | null;
  control_total_paisa: string;
  file_hash: string;
  created_by: string | null;
  file_content?: string;
}

interface LineRow {
  id: string;
  employee_id: string;
  account_number_masked: string;
  ifsc: string;
  amount_paisa: string;
  status: string;
  bank_reference: string | null;
  returned_reason: string | null;
}

const MAX_REFERENCES = 5000;

@Injectable()
export class BankService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * Build the payment instruction for an approved run and persist the batch.
   * The status is GENERATED: building a file is not sending it, and certainly
   * not paying it.
   */
  async generate(context: TenantContext, request: GenerateBankFileRequest): Promise<unknown> {
    if (!isUuid(request.runId)) throw new BadRequestException('runId must be a uuid');
    if (!isBankFormat(request.format)) {
      throw new BadRequestException(`format must be one of: ${BANK_FORMATS.join(', ')}`);
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{ id: string; status: string; entity_id: string }>(
        `SELECT id, status, entity_id FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, request.runId],
      );
      const runRow = run.rows[0];
      if (!runRow) throw new NotFoundException('payroll run not found');
      if (runRow.status !== 'APPROVED' && runRow.status !== 'LOCKED') {
        throw new BadRequestException(
          `payroll run is ${runRow.status}; a bank file requires an APPROVED or LOCKED run`,
        );
      }

      // One live payment instruction per (run, bank). Two GENERATED files for
      // the same run could both be uploaded and pay everyone twice. A FAILED or
      // RECONCILED batch may be regenerated.
      const existing = await client.query<{ id: string }>(
        `SELECT id FROM disbursement_batches
          WHERE tenant_id = $1 AND run_id = $2 AND bank_code = $3
            AND status IN ('GENERATED', 'SENT', 'CONFIRMED')
          LIMIT 1`,
        [context.tenantId, request.runId, request.format],
      );
      const live = existing.rows[0];
      if (live) {
        // The SAME answer the constraint path gives: the reason, not the
        // machinery.
        throw new BadRequestException(BANK_FILE_EXISTS);
      }

      const entity = await client.query<{ name: string }>(
        `SELECT name FROM legal_entities WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runRow.entity_id],
      );
      const companyName = entity.rows[0]?.name ?? '';

      // One ACTIVE primary account per employee (latest version wins). The full
      // number is selected only to render the file; it is never returned.
      const payments = await client.query<PaymentRow>(
        `SELECT s.employee_id, s.net_paisa, e.employee_code, e.full_name,
                b.account_number, b.ifsc
           FROM payroll_statements s
           JOIN employees e ON e.tenant_id = s.tenant_id AND e.id = s.employee_id
           LEFT JOIN LATERAL (
             SELECT account_number, ifsc
               FROM employee_bank_accounts
              WHERE tenant_id = s.tenant_id AND employee_id = s.employee_id
                AND status = 'ACTIVE' AND is_primary
              ORDER BY valid_from DESC, created_at DESC
              LIMIT 1
           ) b ON true
          WHERE s.tenant_id = $1 AND s.run_id = $2
          ORDER BY e.employee_code`,
        [context.tenantId, request.runId],
      );
      if (payments.rows.length === 0) {
        throw new BadRequestException('payroll run has no statements to disburse');
      }

      const lines: BankFileLine[] = [];
      const missingBank: string[] = [];
      for (const row of payments.rows) {
        const net = BigInt(row.net_paisa);
        if (net === 0n) continue; // nothing to move
        if (net < 0n) {
          throw new BadRequestException(
            `employee ${row.employee_code} has a negative net payable (${net.toString()} paise) and cannot be disbursed`,
          );
        }
        if (row.account_number === null || row.ifsc === null) {
          missingBank.push(row.employee_code);
          continue;
        }
        lines.push({
          // The DB line id does not exist yet; employee id is a stable tiebreak
          // (employee code already makes the order unique).
          lineId: row.employee_id,
          employeeCode: row.employee_code,
          beneficiaryName: row.full_name,
          accountNumber: row.account_number,
          ifsc: row.ifsc,
          amountPaisa: net,
          narration: `SALARY-${row.employee_code}`,
        });
      }
      if (missingBank.length > 0) {
        const shown = missingBank.slice(0, 20).join(', ');
        const more = missingBank.length > 20 ? ` (+${missingBank.length - 20} more)` : '';
        throw new BadRequestException(
          `no ACTIVE primary bank account for: ${shown}${more}`,
        );
      }
      if (lines.length === 0) {
        throw new BadRequestException('no positive net payments to disburse');
      }

      // The IFSC of every line is checked against the RBI-derived directory
      // BEFORE the file is built. A bank rejects a file that carries a code
      // naming no branch - after the payroll is locked and after the operator
      // has uploaded the file. Refusing here names the employees to fix.
      const unknownIfsc: string[] = [];
      for (const line of lines) {
        const check = validateIfsc(line.ifsc);
        if (!check.ok) unknownIfsc.push(`${line.employeeCode} (${check.code})`);
      }
      if (unknownIfsc.length > 0) {
        const shown = unknownIfsc.slice(0, 20).join(', ');
        const more = unknownIfsc.length > 20 ? ` (+${unknownIfsc.length - 20} more)` : '';
        throw new BadRequestException(
          `the IFSC of ${shown}${more} is not a branch in the RBI IFSC directory`,
        );
      }

      // The file body embeds the batch id (generic CSV does), so the id is
      // allocated before the file is rendered. Everything is one transaction:
      // a failed insert never leaves a half-written batch behind.
      const batchId = randomUUID();
      const valueDate = new Date().toISOString().slice(0, 10);
      const built = buildBankFile(request.format, {
        batchId,
        valueDate,
        companyName,
        lines,
      });

      try {
        // The live key: the DATABASE refuses a second live payment instruction
        // for the same run and bank (disbursement_batches_live_uq), so the
        // check above is a fast path and not the only thing standing between
        // two overlapping requests and two payment instructions.
        await client.query(
          `INSERT INTO disbursement_batches
             (id, tenant_id, run_id, bank_code, format, status,
              control_total_paisa, file_hash, file_content, created_by, live_key)
           VALUES ($1, $2, $3, $4, $5, 'GENERATED', $6, $7, $8, $9, $10)`,
          [
            batchId,
            context.tenantId,
            request.runId,
            request.format,
            request.format,
            built.controlTotalPaisa.toString(),
            built.fileHash,
            built.content,
            context.userId,
            liveKey(request.runId, request.format),
          ],
        );

        for (const line of lines) {
          await client.query(
            `INSERT INTO disbursement_lines
               (tenant_id, batch_id, run_id, employee_id, account_number_masked, ifsc, amount_paisa, status)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'PENDING')`,
            [
              context.tenantId,
              batchId,
              request.runId,
              line.lineId,
              maskAccountNumber(line.accountNumber),
              line.ifsc,
              line.amountPaisa.toString(),
            ],
          );
        }
      } catch (error) {
        // The database refused the write. Both refusals are the SAME answer to
        // the caller - a 400 that says why - and neither of them may leak the
        // name of an internal constraint.
        if (isUniqueViolation(error)) {
          throw new BadRequestException(duplicateReason(error));
        }
        throw error;
      }

      await this.audit(client, context, 'bank.file.generated', batchId, {
        runId: request.runId,
        format: request.format,
        lineCount: built.lineCount,
        controlTotalPaisa: built.controlTotalPaisa.toString(),
        fileHash: built.fileHash,
      });

      // The operator needs the file body once, to upload it; it is returned
      // here for payroll.bank callers and never logged.
      return this.loadBatch(client, context.tenantId, batchId, true);
    });
  }

  async get(context: TenantContext, batchId: string): Promise<unknown> {
    if (!isUuid(batchId)) throw new BadRequestException('id must be a uuid');
    // The file body contains full account numbers, so it is only included for
    // the role that operates disbursement. payroll.view callers get metadata
    // and masked lines.
    const includeContent = context.roles.includes('payroll.bank');
    return this.db.withTenant(context.tenantId, (client) =>
      this.loadBatch(client, context.tenantId, batchId, includeContent),
    );
  }

  /** GENERATED → SENT: the file has been handed to the bank. */
  async markSent(context: TenantContext, batchId: string): Promise<unknown> {
    if (!isUuid(batchId)) throw new BadRequestException('id must be a uuid');
    return this.db.withTenant(context.tenantId, async (client) => {
      const row = await this.lockBatch(client, context.tenantId, batchId);
      // The file may only leave the building once the bank has confirmed the
      // layout: the formats are ours until then, and an unvalidated file that
      // moves money is a payment nobody can trace.
      if (!(await tenantHasFeature(client, context.tenantId, FEATURE.bankPayment))) {
        throw new ForbiddenException(
          'Sending a bank file is switched off for this tenant until the bank has confirmed the file layout. ' +
            'Generate the file to check it, and switch on the bank_payment feature when the bank agrees.',
        );
      }
      // Maker-checker: the person who hands the money over must not be the
      // person who built the file. One actor who can both generate and send is
      // one actor who can pay the payroll without a second pair of eyes.
      if (row.created_by !== null && row.created_by === context.userId) {
        throw new BadRequestException(
          'Maker-checker: the bank file must be sent by a different user than the one who generated it.',
        );
      }
      this.transition(row.status, 'SENT');
      await client.query(
        `UPDATE disbursement_batches
            SET status = 'SENT', sent_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, batchId],
      );
      await this.audit(client, context, 'bank.batch.sent', batchId, {});
      return this.loadBatch(client, context.tenantId, batchId, false);
    });
  }

  /**
   * Bank confirmation for individual credits. The batch can only become
   * CONFIRMED here, and only when every line is CREDITED.
   */
  async confirm(
    context: TenantContext,
    batchId: string,
    request: ConfirmBankFileRequest,
  ): Promise<unknown> {
    if (!isUuid(batchId)) throw new BadRequestException('id must be a uuid');
    const references = this.validateReferences(request);

    return this.db.withTenant(context.tenantId, async (client) => {
      const batch = await this.lockBatch(client, context.tenantId, batchId);
      // Cannot confirm a batch that was never sent (or confirm twice).
      this.transition(batch.status, 'CONFIRMED');

      for (const entry of references) {
        const line = await client.query<{ id: string; status: string }>(
          `SELECT id, status FROM disbursement_lines
            WHERE tenant_id = $1 AND batch_id = $2 AND id = $3
            FOR UPDATE`,
          [context.tenantId, batchId, entry.lineId],
        );
        const lineRow = line.rows[0];
        if (!lineRow) {
          throw new BadRequestException(`line ${entry.lineId} does not belong to this batch`);
        }
        this.transitionLine(lineRow.status, 'CREDITED');
        await client.query(
          `UPDATE disbursement_lines
              SET status = 'CREDITED', bank_reference = $4
            WHERE tenant_id = $1 AND batch_id = $2 AND id = $3`,
          [context.tenantId, batchId, entry.lineId, entry.reference],
        );
      }

      const target = await this.recomputeBatch(client, context.tenantId, batchId, batch.status);
      await this.audit(
        client,
        context,
        target === 'CONFIRMED' ? 'bank.batch.confirmed' : 'bank.batch.partially_confirmed',
        batchId,
        { creditedLines: references.length, status: target ?? batch.status },
      );
      return this.loadBatch(client, context.tenantId, batchId, false);
    });
  }

  /** A bank return for one line: PENDING → RETURNED. */
  async returnLine(
    context: TenantContext,
    batchId: string,
    request: ReturnBankLineRequest,
  ): Promise<unknown> {
    if (!isUuid(batchId)) throw new BadRequestException('id must be a uuid');
    if (!isUuid(request.lineId)) throw new BadRequestException('lineId must be a uuid');
    const reason = typeof request.reason === 'string' ? request.reason.trim() : '';
    if (reason.length === 0) throw new BadRequestException('reason is required');

    return this.db.withTenant(context.tenantId, async (client) => {
      const batch = await this.lockBatch(client, context.tenantId, batchId);
      // Returns are bank responses: the file must have been sent.
      this.transition(batch.status, 'RECONCILED');

      const line = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM disbursement_lines
          WHERE tenant_id = $1 AND batch_id = $2 AND id = $3
          FOR UPDATE`,
        [context.tenantId, batchId, request.lineId],
      );
      const lineRow = line.rows[0];
      if (!lineRow) {
        throw new BadRequestException(`line ${request.lineId} does not belong to this batch`);
      }
      this.transitionLine(lineRow.status, 'RETURNED');
      await client.query(
        `UPDATE disbursement_lines
            SET status = 'RETURNED', returned_reason = $4
          WHERE tenant_id = $1 AND batch_id = $2 AND id = $3`,
        [context.tenantId, batchId, request.lineId, reason],
      );

      const target = await this.recomputeBatch(client, context.tenantId, batchId, batch.status);
      await this.audit(client, context, 'bank.line.returned', batchId, {
        lineId: request.lineId,
        reason,
        status: target ?? batch.status,
      });
      return this.loadBatch(client, context.tenantId, batchId, false);
    });
  }

  // ── internals ───────────────────────────────────────────────────────────

  private validateReferences(request: ConfirmBankFileRequest): { lineId: string; reference: string }[] {
    if (request === null || typeof request !== 'object' || !Array.isArray(request.bankReferences)) {
      throw new BadRequestException('bankReferences must be an array');
    }
    if (request.bankReferences.length === 0) {
      throw new BadRequestException('bankReferences must not be empty');
    }
    if (request.bankReferences.length > MAX_REFERENCES) {
      throw new BadRequestException(`bankReferences is limited to ${MAX_REFERENCES} entries`);
    }
    const seen = new Set<string>();
    return request.bankReferences.map((entry) => {
      if (entry === null || typeof entry !== 'object') {
        throw new BadRequestException('every bank reference needs lineId and reference');
      }
      if (!isUuid(entry.lineId)) throw new BadRequestException('lineId must be a uuid');
      const reference = typeof entry.reference === 'string' ? entry.reference.trim() : '';
      if (reference.length === 0) {
        throw new BadRequestException(`reference for line ${entry.lineId} is required`);
      }
      if (seen.has(entry.lineId)) {
        throw new BadRequestException(`line ${entry.lineId} appears more than once`);
      }
      seen.add(entry.lineId);
      return { lineId: entry.lineId, reference };
    });
  }

  private async lockBatch(
    client: pg.PoolClient,
    tenantId: string,
    batchId: string,
  ): Promise<{ id: string; status: string; created_by: string | null }> {
    const result = await client.query<{ id: string; status: string; created_by: string | null }>(
      `SELECT id, status, created_by FROM disbursement_batches
        WHERE tenant_id = $1 AND id = $2
        FOR UPDATE`,
      [tenantId, batchId],
    );
    const row = result.rows[0];
    if (!row) throw new NotFoundException('bank file not found');
    return row;
  }

  /**
   * Recompute the batch status from its lines. Only moves the batch forward
   * through the state machine; a still-pending batch stays SENT.
   */
  private async recomputeBatch(
    client: pg.PoolClient,
    tenantId: string,
    batchId: string,
    currentStatus: string,
  ): Promise<BatchStatus | null> {
    const counts = await client.query<{
      pending: string;
      credited: string;
      returned: string;
    }>(
      `SELECT count(*) FILTER (WHERE status = 'PENDING')  AS pending,
              count(*) FILTER (WHERE status = 'CREDITED') AS credited,
              count(*) FILTER (WHERE status = 'RETURNED') AS returned
         FROM disbursement_lines
        WHERE tenant_id = $1 AND batch_id = $2`,
      [tenantId, batchId],
    );
    const row = counts.rows[0];
    const lineCounts: LineCounts = {
      pending: Number(row?.pending ?? 0),
      credited: Number(row?.credited ?? 0),
      returned: Number(row?.returned ?? 0),
    };
    const target = batchStatusAfterLineUpdate(lineCounts);
    if (target === null) return null;

    this.transition(currentStatus, target);
    await client.query(
      `UPDATE disbursement_batches
          SET status = $3,
              confirmed_at = CASE WHEN $3 = 'CONFIRMED' THEN now() ELSE confirmed_at END
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, batchId, target],
    );
    return target;
  }

  /** Map the pure state machine's error to an HTTP 400. */
  private transition(from: string, to: BatchStatus): void {
    try {
      assertBatchTransition(from as BatchStatus, to);
    } catch (error) {
      if (error instanceof DisbursementTransitionError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private transitionLine(from: string, to: LineStatus): void {
    try {
      assertLineTransition(from as LineStatus, to);
    } catch (error) {
      if (error instanceof DisbursementTransitionError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  private async loadBatch(
    client: pg.PoolClient,
    tenantId: string,
    batchId: string,
    includeContent: boolean,
  ): Promise<unknown> {
    const batch = await client.query<BatchRow>(
      `SELECT id, run_id, bank_code, format, status, generated_at, sent_at, confirmed_at,
              control_total_paisa, file_hash, created_by, file_content
         FROM disbursement_batches
        WHERE tenant_id = $1 AND id = $2`,
      [tenantId, batchId],
    );
    const row = batch.rows[0];
    if (!row) throw new NotFoundException('bank file not found');

    const lines = await client.query<LineRow>(
      `SELECT id, employee_id, account_number_masked, ifsc, amount_paisa, status,
              bank_reference, returned_reason
         FROM disbursement_lines
        WHERE tenant_id = $1 AND batch_id = $2
        ORDER BY employee_id`,
      [tenantId, batchId],
    );

    return {
      batch: {
        id: row.id,
        runId: row.run_id,
        bankCode: row.bank_code,
        format: row.format,
        status: row.status,
        generatedAt: row.generated_at,
        sentAt: row.sent_at,
        confirmedAt: row.confirmed_at,
        controlTotalPaise: row.control_total_paisa,
        fileHash: row.file_hash,
        createdBy: row.created_by,
      },
      lines: lines.rows.map((line) => ({
        id: line.id,
        employeeId: line.employee_id,
        // Masked only: the full number never leaves the file body.
        accountNumberMasked: line.account_number_masked,
        ifsc: line.ifsc,
        amountPaisa: line.amount_paisa,
        status: line.status,
        bankReference: line.bank_reference,
        returnedReason: line.returned_reason,
      })),
      ...(includeContent ? { fileContent: row.file_content } : {}),
    };
  }

  private async audit(
    client: pg.PoolClient,
    context: TenantContext,
    action: string,
    entityId: string,
    after: Record<string, unknown>,
  ): Promise<void> {
    await client.query(
      `INSERT INTO audit_log (tenant_id, actor_id, action, entity, entity_id, after)
       VALUES ($1, $2, $3, 'disbursement_batch', $4, $5::jsonb)`,
      [context.tenantId, context.userId, action, entityId, JSON.stringify(after)],
    );
  }
}
