import { BadRequestException, Controller, Get, Inject, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import {
  payslipFileName,
  renderPayslipHtml,
  renderPayslipText,
  renderProtectedPayslipPdf,
} from '@hrms/payslip';
import { toJsonSafe } from '../common/serialize.js';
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
