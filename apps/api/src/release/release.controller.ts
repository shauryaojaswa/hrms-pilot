import { Body, Controller, Get, Headers, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { ReleaseService } from './release.service.js';

@Controller('v1/payroll/runs')
@UseGuards(TenantGuard)
export class ReleaseController {
  constructor(
    @Inject(ReleaseService) private readonly releaseService: ReleaseService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /**
   * Deliver the payslips of a run - all of them, or a named few.
   *
   * `employeeIds` is a SET: it means the same thing in any order, and a
   * replay of the same set is the same request. A payslip that is held is
   * never delivered by this call - hold and publish are how a manager keeps
   * one back and lets the rest go.
   */
  @Post(':id/release')
  async release(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Body() body: any,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    const channel = body?.channel ?? 'EMAIL';
    const employeeIds = Array.isArray(body?.employeeIds) ? body.employeeIds.map(String) : undefined;
    // The request hash covers the run AND the selection - and the selection as
    // a SET: the order a caller happens to send is not part of what it means,
    // so a replay in another order is still a replay.
    const request = { runId: id, channel, employeeIds: employeeIds ? [...employeeIds].sort() : undefined };
    if (!key) return toJsonSafe(await this.releaseService.release(context, id, channel, employeeIds));
    const r = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', `/v1/payroll/runs/${id}/release`, request),
      async () => ({ status: 200, body: await this.releaseService.release(context, id, channel, employeeIds) }),
      { route: 'POST /v1/payroll/runs/:id/release', actorId: context.userId },
    );
    return toJsonSafe(r.body);
  }

  /**
   * Keep one payslip back before it goes out, and let it go again.
   *
   * Hold and publish are separate actions on purpose: keeping Priya's payslip
   * back must not stop everyone else's, and letting it go must not resend the
   * ones already delivered.
   */
  @Post(':id/release/deliveries/:deliveryId/hold')
  async hold(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('deliveryId') deliveryId: string,
    @Body() body: any,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.releaseService.hold(context, id, deliveryId, body?.reason));
  }

  @Post(':id/release/deliveries/:deliveryId/unhold')
  async unhold(
    @Tenant() context: TenantContext,
    @Param('id') id: string,
    @Param('deliveryId') deliveryId: string,
  ): Promise<unknown> {
    requireRoles(context, 'payroll.approve');
    return toJsonSafe(await this.releaseService.unhold(context, id, deliveryId));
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
