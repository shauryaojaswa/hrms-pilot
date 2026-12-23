/**
 * THE REPORTS SURFACE.
 *
 *   GET    /v1/reports/employee-master   (hr.view)   ?format=json|csv|xlsx|pdf (json default)
 *   GET    /v1/reports/headcount         (hr.view)   ?format=...
 *   GET    /v1/reports/joiners-leavers   (hr.view)   ?from&to&kind=... &format=...
 *   GET    /v1/reports/leave-balances    (hr.view)   ?locationId&format=...
 *   GET    /v1/reports/saved-views       (hr.view)   ?report=<kind>
 *   POST   /v1/reports/saved-views       (hr.write)  { report, name, filters } (+ optional Idempotency-Key)
 *   DELETE /v1/reports/saved-views/:id   (hr.write)
 *
 * ONE ROUTE PER REPORT, `format` chooses the representation: the JSON is what
 * the screen shows, and csv/xlsx/pdf is the same report as a file download.
 * A download is answered with the file's bytes, `x-hrms-sha256` over them and
 * an audit row (`report.exported`); a JSON call is not audited.
 *
 * Every filter is validated by `readFilters` before the service runs - an
 * unknown key or a malformed value is a 400, never a quietly ignored filter.
 */
import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  Inject,
  Param,
  Post,
  Query,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { readFilters, readFormat } from './reports.filters.js';
import { ReportsService } from './reports.service.js';
import type { ReportKind } from './reports.types.js';

@Controller('v1/reports')
@UseGuards(TenantGuard)
export class ReportsController {
  constructor(
    @Inject(ReportsService) private readonly reports: ReportsService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Get('employee-master')
  async employeeMaster(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    await this.send(context, 'employee-master', query, response);
  }

  @Get('headcount')
  async headcount(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    await this.send(context, 'headcount', query, response);
  }

  @Get('joiners-leavers')
  async joinersLeavers(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    await this.send(context, 'joiners-leavers', query, response);
  }

  @Get('leave-balances')
  async leaveBalances(
    @Tenant() context: TenantContext,
    @Query() query: Record<string, string | undefined>,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'hr.view');
    await this.send(context, 'leave-balances', query, response);
  }

  @Get('saved-views')
  async listSavedViews(
    @Tenant() context: TenantContext,
    @Query('report') report?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.reports.listSavedViews(context, report));
  }

  @Post('saved-views')
  async createSavedView(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.reports.createSavedView(context, body));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/reports/saved-views', body),
      async () => ({ status: 201, body: await this.reports.createSavedView(context, body) }),
      { route: 'POST /v1/reports/saved-views', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  @Delete('saved-views/:id')
  async deleteSavedView(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.reports.deleteSavedView(context, id));
  }

  private async send(
    context: TenantContext,
    kind: ReportKind,
    query: Record<string, string | undefined>,
    response: Response,
  ): Promise<void> {
    const format = readFormat(query.format);
    const filterQuery: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(query)) {
      if (key !== 'format') filterQuery[key] = value;
    }
    const filters = readFilters(kind, filterQuery);
    const result = await this.reports.run(context, kind, filters, format);
    if (result.kind === 'json') {
      response.status(200).json(toJsonSafe(result.body));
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
