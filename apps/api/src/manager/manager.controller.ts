import { Body, Controller, Get, Inject, Param, Put, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ManagerService } from './manager.service.js';

@Controller('v1/manager')
@UseGuards(TenantGuard)
export class ManagerController {
  constructor(@Inject(ManagerService) private readonly svc: ManagerService) {}

  @Put('reports/:employeeId')
  async setReportingLine(
    @Tenant() context: TenantContext,
    @Param('employeeId') employeeId: string,
    @Body() body: { managerId: string | null },
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.svc.setReportingLine(context, employeeId, body?.managerId ?? null));
  }

  @Get('team')
  async team(@Tenant() context: TenantContext, @Query('period') period?: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    const p = period ?? new Date().toISOString().slice(0, 7);
    return toJsonSafe(await this.svc.team(context, p));
  }

  @Get('approvals')
  async approvals(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.svc.approvals(context));
  }
}