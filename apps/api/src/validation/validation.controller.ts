import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ValidationService } from './validation.service.js';

@Controller('v1/validation')
@UseGuards(TenantGuard)
export class ValidationController {
  constructor(@Inject(ValidationService) private readonly validation: ValidationService) {}

  @Get('report')
  async report(
    @Tenant() context: TenantContext,
    @Query('period') period: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.validation.runReport(context, period));
  }

  @Get('reports')
  async reports(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.validation.listReports(context));
  }
}