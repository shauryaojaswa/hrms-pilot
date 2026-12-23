import { Body, Controller, Delete, Get, Headers, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { OneTimeEntriesService } from './one-time-entries.service.js';

/**
 * One-time entries: a bonus, an arrear, a recovery - money outside the salary
 * version.
 *
 *   GET    /v1/payroll/one-time-entries?periodId=&employeeId=   (payroll.view)
 *   POST   /v1/payroll/one-time-entries                          (payroll.run)
 *   DELETE /v1/payroll/one-time-entries/:id                      (payroll.run)
 *
 * Writing needs the payroll-run role: an entry changes what a run pays. A
 * delete is refused once a run exists for the period.
 */
@Controller('v1/payroll/one-time-entries')
@UseGuards(TenantGuard)
export class OneTimeEntriesController {
  constructor(
    @Inject(OneTimeEntriesService) private readonly entries: OneTimeEntriesService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Get()
  async list(
    @Tenant() context: TenantContext,
    @Query('periodId') periodId?: string,
    @Query('employeeId') employeeId?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.view');
    const items = await this.entries.list(context, { periodId, employeeId });
    return toJsonSafe({ items, total: items.length });
  }

  @Post()
  async create(
    @Tenant() context: TenantContext,
    @Body() body: unknown,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    if (!key) return toJsonSafe(await this.entries.create(context, body ?? {}));
    const result = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/payroll/one-time-entries', body),
      async () => ({ status: 201, body: await this.entries.create(context, body ?? {}) }),
      { route: 'POST /v1/payroll/one-time-entries', actorId: context.userId },
    );
    return toJsonSafe(result.body);
  }

  @Delete(':id')
  async remove(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'payroll.run');
    return toJsonSafe(await this.entries.remove(context, id));
  }
}
