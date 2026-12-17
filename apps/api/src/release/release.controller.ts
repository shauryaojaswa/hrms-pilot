import { Body, Controller, Get, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ReleaseService } from './release.service.js';

@Controller('v1/payroll/runs')
@UseGuards(TenantGuard)
export class ReleaseController {
  constructor(@Inject(ReleaseService) private readonly releaseService: ReleaseService) {}

  @Post(':id/release')
  async release(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: any,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    const channel = body?.channel ?? 'EMAIL';
    return toJsonSafe(await this.releaseService.release(context, id, channel));
  }

  @Get(':id/release')
  async status(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.releaseService.status(context, id));
  }

  @Post(':id/release/retry')
  async retry(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: any,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.releaseService.retry(context, id, body?.deliveryId));
  }

  @Post(':id/release/deliveries/:deliveryId/retry')
  async retryOne(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('deliveryId') deliveryId: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.releaseService.retry(context, id, deliveryId));
  }
}
