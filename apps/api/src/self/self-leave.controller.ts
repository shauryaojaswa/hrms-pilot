import { Body, Controller, Headers, Inject, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { SelfPrincipalGuard } from './self-principal.guard.js';
import { SelfService } from './self.service.js';

/**
 * The employee's OWN leave request, written by the employee.
 *
 * It lives beside self-documents and self-letters: a self surface write takes
 * its input in a body the same way those do, and the ONE rule of the surface
 * is kept - nothing in that body can name an employee. The employee is the
 * session (`SelfPrincipalGuard` resolved it), the row is written under the
 * self RLS narrowing, and an `employeeId` key in the body is simply not one
 * of the fields this route reads. `apps/api/test/self-attendance` proves it
 * by sending one.
 */
@Controller('v1/self')
@UseGuards(TenantGuard, SelfPrincipalGuard)
export class SelfLeaveController {
  constructor(
    @Inject(SelfService) private readonly self: SelfService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  /**
   * The caller requests leave for themselves.
   *
   * Idempotent when the caller says how: a browser that retries a request
   * after a flaky connection must not end up with two leave requests.
   */
  @Post('leave-requests')
  async createLeaveRequest(
    @Tenant() ctx: TenantContext,
    @Body()
    body: {
      leaveTypeId?: string;
      startDate?: string;
      endDate?: string;
      days?: string | number;
      reason?: string;
    },
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    const request = {
      leaveTypeId: body?.leaveTypeId,
      startDate: body?.startDate,
      endDate: body?.endDate,
      days: body?.days,
      reason: body?.reason,
    };
    if (!key) return toJsonSafe(await this.self.createLeaveRequest(ctx, request));
    const r = await this.idem.run(
      ctx.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/self/leave-requests', request),
      async () => ({ status: 201, body: await this.self.createLeaveRequest(ctx, request) }),
      { route: 'POST /v1/self/leave-requests', actorId: ctx.userId },
    );
    return toJsonSafe(r.body);
  }
}
