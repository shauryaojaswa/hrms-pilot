import { Controller, Get, Inject, Param, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { PerDaySalaryService } from './per-day-salary.service.js';

/**
 * Per-day salary for a run: the rate view and the day view, computed from
 * the run's frozen snapshots, lines and statements.
 *
 *   GET /v1/payroll/runs/:id/per-day?view=rate|day&format=json (payroll.view)
 *   GET ...&format=xlsx|pdf|csv                                (payroll.export)
 */
@Controller('v1/payroll')
@UseGuards(TenantGuard)
export class PerDaySalaryController {
  constructor(@Inject(PerDaySalaryService) private readonly perDay: PerDaySalaryService) {}

  @Get('runs/:id/per-day')
  async get(
    @Tenant() context: TenantContext,
    @Res() response: Response,
    @Param('id') runId: string,
    @Query('view') view?: string,
    @Query('format') format?: string,
    @Query('employeeId') employeeId?: string,
  ): Promise<void> {
    const wantsFile = format !== undefined && format !== 'json';
    requireRoles(context, wantsFile ? 'payroll.export' : 'payroll.view');
    const result = await this.perDay.report(context, runId, { view, format, employeeId });
    if (result.kind === 'json') {
      response.status(200).type('application/json').send(toJsonSafe(result.body));
      return;
    }
    response
      .status(200)
      .type(result.contentType)
      .setHeader('content-disposition', `attachment; filename="${result.filename}"`)
      .setHeader('x-content-type-options', 'nosniff')
      .setHeader('cache-control', 'no-store')
      .setHeader('x-hrms-sha256', result.sha256)
      .send(result.body);
  }
}
