import { BadRequestException, Controller, Get, Inject, NotFoundException, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import {
  payslipFileName,
  renderPayslipHtml,
  renderPayslipText,
  renderProtectedPayslipPdf,
} from '@hrms/payslip';
import { renderStoredZip } from '@hrms/tabular-export';
import { writeAuditLog } from '../audit/audit-log.js';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { derivePayslipOwnerPassword, derivePayslipPassword } from './payslip-password.js';
import { PayslipService } from './payslip.service.js';

/**
 * A payslip as the employee sees it.
 *
 * The HTML is a self-contained, print-ready A4 document (inline styles, no
 * scripts) — a payroll manager can email it and an employee can print it. The
 * `trace` inside the underlying result is what makes a "why is my PF this
 * much?" question answerable without an engineer.
 *
 * The PDF is the same document as a file: the same model, the same sections
 * and the same amounts, rendered without a browser. It is byte-identical for
 * the same model, so it can be hashed, archived and attached to an email.
 *
 * THE PDF THE EMPLOYEE DOWNLOADS IS PROTECTED. It carries the gross pay, the
 * deductions, the name and the account number, so it is written with the PDF
 * standard security handler around it: the file says nothing until the
 * password opens it. The password is the employee's own (see
 * `payslip-password.ts`), and the employee is told it in the self-service
 * portal - see `PayslipPasswordController`.
 */
@Controller('v1/payroll/payslips')
@UseGuards(TenantGuard)
export class PayslipsController {
  constructor(
    // Explicit @Inject: esbuild does not emit design:paramtypes metadata.
    @Inject(PayslipService) private readonly payslips: PayslipService,
    @Inject(DatabaseService) private readonly db: DatabaseService,
  ) {}

  @Get()
  async listPayslips(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId?: string,
  ): Promise<unknown> {
    const target = employeeId ?? context.employeeId ?? undefined;
    if (!target) throw new BadRequestException('employeeId is required');
    if (context.employeeId !== target) requireRoles(context, 'payroll.view');
    const items = await this.payslips.list(context, target);
    return toJsonSafe({ items });
  }

  /**
   * All payslip PDFs of one run in a single ZIP archive (`payroll.export`).
   *
   * Each PDF inside the archive is STILL password-protected with its own
   * employee's password — a leaked archive opens nothing on its own. Runs
   * that are not locked get `-DRAFT` in the archive filename. Declared BEFORE
   * `@Get(':employeeId')` so `archive` is never read as an employee id.
   */
  @Get('archive')
  async downloadArchive(
    @Tenant() context: TenantContext,
    @Query('runId') runId: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'payroll.export');
    if (!runId || !isUuid(runId)) throw new BadRequestException('runId (uuid) is required');

    // Synchronous HTTP budget guard: Fargate api runs on 0.5 vCPU and each
    // protected PDF takes ~0.35-0.4s of CPU there, so >~120 PDFs would run past
    // ALB/CloudFront's 60s origin response timeout (and hold CPU for minutes).
    // Bounded clearly with 400 rather than timing out and disrupting the task.
    const MAX_ARCHIVE = 120;
    const info = await this.db.withTenant(context.tenantId, async (client) => {
      const run = await client.query<{ id: string; status: string; entity_id: string }>(
        `SELECT id, status, entity_id FROM payroll_runs WHERE tenant_id = $1 AND id = $2`,
        [context.tenantId, runId],
      );
      const found = run.rows[0];
      if (!found || (context.entityIds && !context.entityIds.includes(found.entity_id))) {
        throw new NotFoundException('payroll run not found');
      }
      const emps = await client.query<{ employee_id: string }>(
        `SELECT s.employee_id FROM payroll_statements s
          WHERE s.tenant_id = $1 AND s.run_id = $2
          ORDER BY s.employee_id
          LIMIT ${MAX_ARCHIVE + 1}`,
        [context.tenantId, runId],
      );
      if (emps.rows.length === 0) {
        throw new NotFoundException('this run has no stored payslips');
      }
      if (emps.rows.length > MAX_ARCHIVE) {
        throw new BadRequestException(
          `an archive is bounded at ${MAX_ARCHIVE} payslips per download (this run has more); download individual payslip PDFs instead`,
        );
      }
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'payslip.archive_exported',
        entity: 'payroll_run',
        entityId: runId,
        after: {
          runId,
          status: found.status,
          count: emps.rows.length,
          protectedPdfs: true,
        },
      });
      return { status: found.status, employeeIds: emps.rows.map((r) => r.employee_id) };
    });

    // One batched query for all payslip models (instead of ~8 round-trips per
    // employee). Render sequentially and yield a real macrotask turn after every
    // PDF (setTimeout 0 -> timers + poll I/O phase, not just microtasks) so
    // /health/ready keeps responding in milliseconds while PDFKit uses CPU.
    // Without a macrotask yield, a 37s microtask chain starves health checks and
    // ALB deregisters/kills the task mid-download (502). Sequential order also
    // keeps the archive entry order and duplicate-name disambiguation exact.
    const built = await this.payslips.buildMany(context, info.employeeIds, runId);
    const files: Array<{ name: string; content: Uint8Array }> = [];
    const seenNames = new Set<string>();
    for (const { employeeId, model } of built) {
      const document = await renderProtectedPayslipPdf(model, {
        userPassword: derivePayslipPassword(context.tenantId, employeeId),
        ownerPassword: derivePayslipOwnerPassword(context.tenantId, employeeId),
      });
      // Never put a PDF in the archive that failed its own password proof.
      if (!document.protected) {
        throw new BadRequestException(
          'a payslip PDF failed its password-protection check and the archive was not produced',
        );
      }
      let base = payslipFileName(model, 'pdf');
      if (info.status !== 'LOCKED' && info.status !== 'PUBLISHED') {
        base = base.replace(/\.pdf$/, '-DRAFT.pdf');
      }
      if (seenNames.has(base)) base = base.replace(/\.pdf$/, `-${employeeId.slice(0, 8)}.pdf`);
      seenNames.add(base);
      files.push({ name: base, content: document.bytes });
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const zip = renderStoredZip(files, MAX_ARCHIVE);
    const draftSuffix = info.status === 'LOCKED' || info.status === 'PUBLISHED' ? '' : '-DRAFT';
    response
      .status(200)
      .type('application/zip')
      .setHeader('content-disposition', `attachment; filename="payslips-${runId.slice(0, 8)}${draftSuffix}.zip"`)
      .setHeader('cache-control', 'no-store')
      .setHeader('x-content-type-options', 'nosniff')
      .send(Buffer.from(zip));
  }

  @Get(':employeeId')
  async getPayslip(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Query('runId') runId: string | undefined,
    @Query('format') format: 'html' | 'text' | 'json' | undefined,
    @Res() response: Response,
  ): Promise<void> {
    if (context.employeeId !== employeeId) requireRoles(context, 'payroll.view');
    const { model } = await this.payslips.build(context, employeeId, runId ?? '');

    const wanted = format ?? 'html';
    if (wanted === 'json') {
      response
        .status(200)
        .type('application/json')
        .send(JSON.stringify(toJsonSafe(model), null, 2));
      return;
    }

    const body = wanted === 'text' ? renderPayslipText(model) : renderPayslipHtml(model);
    const extension = wanted === 'text' ? 'txt' : 'html';
    const filename = payslipFileName(model, extension);
    response
      .status(200)
      .type(wanted === 'text' ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8')
      .setHeader('content-disposition', `inline; filename="${filename}"`)
      .send(body);
  }

  /**
   * The payslip as a PDF file.
   *
   * The same tenant, the same employee, the same run and the same
   * authorization as the HTML route - a payslip PDF must never be the one
   * document that a caller can reach who may not read the payslip.
   *
   * The document is PROTECTED: it is written with the PDF standard security
   * handler and the employee's own password, and it is proved openable with
   * that password before it is served. A protected file the employee cannot
   * open is worse than an unprotected one, so if the proof fails the plain
   * document is served instead - and the failure is logged, never silent.
   *
   * The password is NOT in the response. Not in the body (the body is the
   * encrypted document), not in a header, not in the file name, and not in
   * the URL. The employee is told it in the self-service portal, in a
   * response that is never cached.
   */
  @Get(':employeeId/pdf')
  async getPayslipPdf(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Query('runId') runId: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    if (context.employeeId !== employeeId) requireRoles(context, 'payroll.view');
    if (!runId) throw new BadRequestException('runId is required');
    const { model } = await this.payslips.build(context, employeeId, runId);

    const document = await renderProtectedPayslipPdf(model, {
      userPassword: derivePayslipPassword(context.tenantId, employeeId),
      ownerPassword: derivePayslipOwnerPassword(context.tenantId, employeeId),
    });
    if (!document.protected) {
      // The message carries no secret: the password is never logged, not here
      // and not anywhere else.
      // eslint-disable-next-line no-console
      console.error(
        '[payslip] the protected PDF did not open with its own password; the plain document was served',
      );
    }

    response
      .status(200)
      .type('application/pdf')
      .setHeader('content-disposition', `attachment; filename="${payslipFileName(model, 'pdf')}"`)
      // A payslip is salary data: it must not be cached anywhere.
      .setHeader('cache-control', 'no-store')
      .send(document.bytes);
  }
}
