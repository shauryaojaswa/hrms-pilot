import { Body, Controller, Get, Headers, Inject, Param, Post, Put, Query, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createHash } from 'node:crypto';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { LeaveService } from './leave.service.js';

/**
 * The bytes of the workbook, wherever they arrived (multipart file part or
 * raw request body). Same rule as the attendance import.
 */
function workbookBytes(file?: { buffer?: Buffer }, body?: unknown): Buffer | null {
  if (file?.buffer && file.buffer.length > 0) return file.buffer;
  if (Buffer.isBuffer(body) && body.length > 0) return body;
  return null;
}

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

  /**
   * POST /v1/leave/upload          (hr.write)  - preview
   * POST /v1/leave/upload?commit=true  (hr.write) - apply
   *
   * The body is either JSON `{ rows: [...] }` (with `confirmations` for the
   * rows a human decided) or an .xlsx workbook, as a multipart `file` part or
   * as the raw request body. A preview can show fuzzy employee suggestions,
   * so both modes require hr.write.
   */
  @Post('upload')
  @UseInterceptors(FileInterceptor('file'))
  async upload(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer?: Buffer },
    @Body() body?: any,
    @Query('commit') commit?: string,
    @Query('type') type?: string,
    @Query('leaveTypeId') leaveTypeId?: string,
    @Headers('idempotency-key') key?: string,
  ): Promise<unknown> {
    requireRoles(context, 'hr.write');
    const workbook = workbookBytes(file, body);
    const payload = {
      workbook,
      body: Buffer.isBuffer(body) ? undefined : body,
      commit: commit === 'true' || commit === '1',
      type: type ?? null,
      leaveTypeId: leaveTypeId ?? null,
    };
    if (!key || !payload.commit) return toJsonSafe(await this.leave.uploadLeave(context, payload));
    // The key protects the COMMIT - the call that writes ledger and attendance.
    // A workbook is hashed by its bytes, JSON rows by their content.
    const fingerprint = {
      commit: true,
      type: payload.type,
      leaveTypeId: payload.leaveTypeId,
      rows: payload.body?.rows ?? null,
      confirmations: payload.body?.confirmations ?? null,
      workbookSha256: workbook ? createHash('sha256').update(workbook).digest('hex') : null,
    };
    const r = await this.idem.run(
      context.tenantId,
      key,
      IdempotencyService.hashRequest('POST', '/v1/leave/upload', fingerprint),
      async () => ({ status: 201, body: await this.leave.uploadLeave(context, payload) }),
      { route: 'POST /v1/leave/upload', actorId: context.userId },
    );
    return toJsonSafe(r.body);
  }

  // ───────────────────────── O8: opening balances + monthly credit ─────────────────────────
  //
  // Route literals ('opening-balances', 'credit-policy', 'summary-breakdown')
  // are declared BEFORE the ':id' route of the same method, so a batch id can
  // never be read as a literal.

  /** GET /v1/leave/summary-breakdown - opening / credit / availed / closing per type. */
  @Get('summary-breakdown')
  async summaryBreakdown(
    @Tenant() context: TenantContext,
    @Query('employeeId') employeeId: string,
  ): Promise<unknown> {
    // Same rule as `balance`: your own breakdown needs no hr role, anyone
    // else's does.
    if (context.employeeId !== employeeId) requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.summaryBreakdown(context, employeeId));
  }

  @Get('credit-policy')
  async getCreditPolicy(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.getCreditPolicy(context));
  }

  @Put('credit-policy')
  async saveCreditPolicy(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.leave.saveCreditPolicy(context, body));
  }

  @Post('opening-balances')
  async proposeOpeningBalances(@Tenant() context: TenantContext, @Body() body: any, @Headers('idempotency-key') key?: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    if (!key) return toJsonSafe(await this.leave.proposeOpeningBalances(context, body));
    const r = await this.idem.run(context.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/leave/opening-balances', body), async () => ({ status: 201, body: await this.leave.proposeOpeningBalances(context, body) }), { route: 'POST /v1/leave/opening-balances', actorId: context.userId });
    return toJsonSafe(r.body);
  }

  @Get('opening-balances')
  async listOpeningBalances(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.listOpeningImports(context));
  }

  @Get('opening-balances/:id')
  async getOpeningBalance(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.leave.getOpeningImport(context, id));
  }

  @Post('opening-balances/:id/approve')
  async approveOpeningBalances(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.leave.approveOpeningBalances(context, id));
  }

  @Post('opening-balances/:id/reject')
  async rejectOpeningBalance(@Tenant() context: TenantContext, @Param('id') id: string, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.leave.rejectOpeningBalance(context, id, body));
  }
}
