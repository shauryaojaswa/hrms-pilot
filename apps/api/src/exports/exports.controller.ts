import { BadRequestException, Body, Controller, Get, Inject, Post, Query, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { isUuid } from '../common/validation.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ExportsService, type ExportKind } from './exports.service.js';

/**
 * Statutory exports (API-CONTRACT.md). Every route needs `payroll.export` and a
 * `runId`; each returns `{ filename, contentType, content }` where `content` is
 * the file body, so the frontend can offer a download without another call.
 */
@Controller('v1/exports')
@UseGuards(TenantGuard)
export class ExportsController {
  constructor(@Inject(ExportsService) private readonly exports: ExportsService) {}

  @Get('ecr')
  async ecr(@Tenant() context: TenantContext, @Query('runId') runId?: string): Promise<unknown> {
    return this.build(context, 'ecr', runId);
  }

  @Post('ecr/filings')
  async recordEcrFiling(@Tenant() context: TenantContext, @Body() body: unknown): Promise<unknown> {
    requireRoles(context, 'payroll.export');
    return toJsonSafe(await this.exports.recordEcrFiling(context, body));
  }

  @Get('ecr/re-ecr')
  async planReEcr(
    @Tenant() context: TenantContext,
    @Query('runId') runId?: string,
    @Query('returnType') returnType?: string,
    @Query('targetUans') targetUans?: string,
    @Query('otherReturnInProcess') otherReturnInProcess?: string,
    @Query('paymentProcessInitialized') paymentProcessInitialized?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.export');
    return toJsonSafe(
      await this.exports.planReEcr(context, { runId, returnType, targetUans, otherReturnInProcess, paymentProcessInitialized }),
    );
  }

  @Get('esi')
  async esi(@Tenant() context: TenantContext, @Query('runId') runId?: string): Promise<unknown> {
    return this.build(context, 'esi', runId);
  }

  @Get('pt')
  async pt(@Tenant() context: TenantContext, @Query('runId') runId?: string): Promise<unknown> {
    return this.build(context, 'pt', runId);
  }

  @Get('lwf')
  async lwf(@Tenant() context: TenantContext, @Query('runId') runId?: string): Promise<unknown> {
    return this.build(context, 'lwf', runId);
  }

  @Get('24q')
  async form24q(@Tenant() context: TenantContext, @Query('runId') runId?: string): Promise<unknown> {
    return this.build(context, '24q', runId);
  }

  @Get('employee-register')
  async employeeRegister(
    @Tenant() context: TenantContext,
    @Query('runId') runId?: string,
  ): Promise<unknown> {
    return this.build(context, 'employee-register', runId);
  }

  /**
   * The ESI file as a real workbook.
   *
   * The statutory files are answered as JSON, because that is what the web
   * app downloads. A workbook is bytes, so it is returned as a file - with the
   * same "this layout has not been validated against the portal" truth in its
   * headers, because that truth must travel with the file.
   */
  @Get('esi.xlsx')
  async esiWorkbook(
    @Tenant() context: TenantContext,
    @Query('runId') runId: string | undefined,
    @Res() response: Response,
  ): Promise<void> {
    requireRoles(context, 'payroll.export');
    if (runId === undefined || !isUuid(runId)) {
      throw new BadRequestException('runId must be a uuid');
    }
    const file = await this.exports.buildFile(context, 'esi-xlsx', runId);
    response
      .status(200)
      .type(file.contentType)
      .setHeader('content-disposition', `attachment; filename="${file.filename}"`)
      .setHeader('x-hrms-verification', file.verification?.status ?? 'UNVERIFIED')
      .setHeader('x-hrms-verification-note', file.verification?.note ?? '')
      .send(file.content);
  }

  private async build(
    context: TenantContext,
    kind: ExportKind,
    runId: string | undefined,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.export');
    if (runId === undefined || !isUuid(runId)) {
      throw new BadRequestException('runId must be a uuid');
    }
    return toJsonSafe(await this.exports.build(context, kind, runId));
  }
}
