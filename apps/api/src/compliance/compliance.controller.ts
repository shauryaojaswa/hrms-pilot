import { BadRequestException, Body, Controller, Get, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ComplianceService } from './compliance.service.js';

@Controller('v1/compliance')
@UseGuards(TenantGuard)
export class ComplianceController {
  constructor(@Inject(ComplianceService) private readonly compliance: ComplianceService) {}

  @Get('calendar')
  async calendar(
    @Tenant() context: TenantContext,
    @Query('period') period?: string,
    @Query('state') state?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    if (!period) throw new BadRequestException('period required');
    return toJsonSafe(await this.compliance.calendar(context, period, state));
  }

  @Post('items/:id/filings')
  async recordFiling(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: any,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.compliance.recordFiling(context, id, body));
  }

  @Get('summary')
  async summary(
    @Tenant() context: TenantContext,
    @Query('period') period?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    if (!period) throw new BadRequestException('period required');
    return toJsonSafe(await this.compliance.summary(context, period));
  }
}
