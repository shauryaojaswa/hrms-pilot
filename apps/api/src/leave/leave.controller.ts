import { Body, Controller, Get, Headers, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { LeaveService } from './leave.service.js';

@Controller('v1/leave')
@UseGuards(TenantGuard)
export class LeaveController {
  constructor(
    @Inject(LeaveService) private readonly leave: LeaveService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Get('types')
  async listTypes(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.listTypes(context));
  }

  @Post('types')
  async createType(@Tenant() context: TenantContext, @Body() body: any, @Headers('idempotency-key') key?: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.leave.createType(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/leave/types', body), async () => ({ status: 201, body: await this.leave.createType(context, body) }), { route: 'POST /v1/leave/types', actorId: context.userId });
    return toJsonSafe(r.body);
  }

  @Get('balance')
  async balance(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId: string,
    @Query('leaveTypeId') leaveTypeId?: string,
  ): Promise<unknown> {
    if (context.employeeId !== employeeId) requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.balance(context, employeeId, leaveTypeId));
  }

  @Get('requests')
  async listRequests(@Tenant() context: TenantContext, @Query('employeeId') employeeId?: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.listRequests(context, employeeId));
  }

  @Post('requests')
  async createRequest(@Tenant() context: TenantContext, @Body() body: any, @Headers('idempotency-key') key?: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.leave.createRequest(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/leave/requests', body), async () => ({ status: 201, body: await this.leave.createRequest(context, body) }), { route: 'POST /v1/leave/requests', actorId: context.userId });
    return toJsonSafe(r.body);
  }

  @Post('requests/:id/approve')
  async approve(@Tenant() context: TenantContext, @Param('id') id: string, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.leave.approveRequest(context, id, body));
  }

  @Post('requests/:id/reject')
  async reject(@Tenant() context: TenantContext, @Param('id') id: string, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.leave.rejectRequest(context, id, body));
  }

  @Post('accrual')
  async accrual(@Tenant() context: TenantContext, @Body() body: any, @Headers('idempotency-key') key?: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.leave.accrue(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/leave/accrual', body), async () => ({ status: 201, body: await this.leave.accrue(context, body) }), { route: 'POST /v1/leave/accrual', actorId: context.userId });
    return toJsonSafe(r.body);
  }

  @Post('carry-forward')
  async carryForward(@Tenant() context: TenantContext, @Body() body: any, @Headers('idempotency-key') key?: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.leave.carryForward(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/leave/carry-forward', body), async () => ({ status: 201, body: await this.leave.carryForward(context, body) }), { route: 'POST /v1/leave/carry-forward', actorId: context.userId });
    return toJsonSafe(r.body);
  }

  @Post('encashments')
  async encash(@Tenant() context: TenantContext, @Body() body: any, @Headers('idempotency-key') key?: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.leave.encash(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/leave/encashments', body), async () => ({ status: 201, body: await this.leave.encash(context, body) }), { route: 'POST /v1/leave/encashments', actorId: context.userId });
    return toJsonSafe(r.body);
  }
}
