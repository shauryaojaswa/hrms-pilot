import { Controller, Get, Inject, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { AuditService } from './audit.service.js';

@Controller('v1/audit')
@UseGuards(TenantGuard)
export class AuditController {
  constructor(@Inject(AuditService) private readonly audit: AuditService) {}

  /**
   * Walk the tenant's hash chain and report the first break. Declared before
   * the list route so "verify" is never captured as an entity filter.
   */
  @Get('verify')
  async verify(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    return toJsonSafe(await this.audit.verify(context.tenantId));
  }

  @Get()
  async list(
    @Tenant() context: TenantContext,
    @Query('entity') entity?: string,
    @Query('entityId') entityId?: string,
    @Query('actorId') actorId?: string,
    @Query('action') action?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('cursor') cursor?: string,
    @Query('limit') limit?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    const parsed = limit === undefined ? undefined : Number.parseInt(limit, 10);
    return toJsonSafe(
      await this.audit.list(context.tenantId, {
        entity,
        entityId,
        actorId,
        action,
        from,
        to,
        cursor,
        limit: Number.isNaN(parsed) ? undefined : parsed,
      }),
    );
  }
}
