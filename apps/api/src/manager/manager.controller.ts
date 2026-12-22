import { Body, Controller, Get, Headers, Inject, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ManagerService } from './manager.service.js';

@Controller('v1/manager')
@UseGuards(TenantGuard)
export class ManagerController {
  constructor(
    @Inject(ManagerService) private readonly svc: ManagerService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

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

  /**
   * The inbox: everything waiting for this caller's decision, grouped by the
   * kind of request it is.
   */
  @Get('approvals')
  async approvals(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.svc.approvals(context));
  }

  /**
   * THE BULK DECISION.
   *
   * One endpoint decides several requests: leave requests and attendance
   * corrections, approved or rejected, in one call.
   *
   * It is idempotent. A client that sends an `Idempotency-Key` gets the
   * SAME answer for the same request - the original one, replayed - instead
   * of deciding the requests twice. The same key with a DIFFERENT body is a
   * 409 that names the mistake, and a retry after a crash takes the key
   * over rather than being refused for ever.
   *
   * A decision the caller's scope does not allow is a 403 that names the
   * request and the reason, and NOTHING is decided: the refusal is audited
   * in the same hash-chained trail as every other action.
   */
  @Post('decisions')
  async decide(
    @Tenant() context: TenantContext,
    @Body() body: any,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) {
      return toJsonSafe(await this.svc.decideBulk(context, body));
    }
    const r = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/manager/decisions', body),
      async () => ({ status: 200, body: await this.svc.decideBulk(context, body) }),
      { route: 'POST /v1/manager/decisions', actorId: context.userId },
    );
    return toJsonSafe(r.body);
  }
}
