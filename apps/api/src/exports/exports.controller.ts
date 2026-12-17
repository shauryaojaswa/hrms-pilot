import { BadRequestException, Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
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
