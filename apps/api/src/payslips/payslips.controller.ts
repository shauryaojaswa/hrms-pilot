import { BadRequestException, Controller, Get, Inject, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { renderPayslipHtml, renderPayslipText } from '@hrms/payslip';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { PayslipService } from './payslip.service.js';

/**
 * A payslip as the employee sees it.
 *
 * The HTML is a self-contained, print-ready A4 document (inline styles, no
 * scripts) — a payroll manager can email it and an employee can print it. The
 * `trace` inside the underlying result is what makes a "why is my PF this
 * much?" question answerable without an engineer.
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
    const filename = `payslip-${model.employee.employeeCode}-${model.period.year}-${String(model.period.month).padStart(2, '0')}.${extension}`;
    response
      .status(200)
      .type(wanted === 'text' ? 'text/plain; charset=utf-8' : 'text/html; charset=utf-8')
      .setHeader('content-disposition', `inline; filename="${filename}"`)
      .send(body);
  }
}
