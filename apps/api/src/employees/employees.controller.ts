import { Body, Controller, ForbiddenException, Get, Headers, Inject, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { IdempotencyService } from '../idempotency/idempotency.service.js';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { EmployeesService } from './employees.service.js';

@Controller('v1/employees')
@UseGuards(TenantGuard)
export class EmployeesController {
  constructor(
    @Inject(EmployeesService) private readonly svc: EmployeesService,
    @Inject(IdempotencyService) private readonly idem: IdempotencyService,
  ) {}

  @Get()
  async list(@Tenant() ctx: TenantContext, @Query() q: any) {
    requireRoles(ctx, 'hr.view');
    return toJsonSafe(await this.svc.list(ctx.tenantId, q));
  }

  @Post()
  async create(@Tenant() ctx: TenantContext, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.create(ctx.tenantId, body));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('POST', '/v1/employees', body), async () => ({
      status: 201,
      body: await this.svc.create(ctx.tenantId, body),
    }), { route: 'POST /v1/employees', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }

  @Get('me')
  async me(@Tenant() ctx: TenantContext) {
    if (!ctx.employeeId) throw new ForbiddenException('not bound to an employee');
    return toJsonSafe(await this.svc.get(ctx.tenantId, ctx.employeeId));
  }

  @Get(':id')
  async get(
    @Tenant() ctx: TenantContext,
    @Param('id') id: string,
    @Query('includeInactiveFields') includeInactiveFields?: string,
  ) {
    if (ctx.employeeId !== id) requireRoles(ctx, 'hr.view');
    return toJsonSafe(
      await this.svc.get(ctx.tenantId, id, {
        includeInactiveFields: includeInactiveFields === 'true' || includeInactiveFields === '1',
      }),
    );
  }

  @Post('bulk-status')
  async bulkStatus(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.bulkActivateDrafts(ctx.tenantId, body, ctx.userId));
  }

  @Patch(':id')
  async patch(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.patch(ctx.tenantId, id, body));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('PATCH', `/v1/employees/${id}`, body), async () => ({
      status: 201,
      body: await this.svc.patch(ctx.tenantId, id, body),
    }), { route: 'PATCH /v1/employees/:id', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }

  @Get(':id/salary-versions')
  async listSv(@Tenant() ctx: TenantContext, @Param('id') id: string) {
    if (ctx.employeeId !== id) requireRoles(ctx, 'hr.view');
    const items = await this.svc.listSalaryVersions(ctx.tenantId, id);
    return toJsonSafe({ items });
  }

  @Post(':id/salary-versions')
  async createSv(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.createSalaryVersion(ctx.tenantId, id, body, ctx.userId));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('POST', `/v1/employees/${id}/salary-versions`, body), async () => ({
      status: 201,
      body: await this.svc.createSalaryVersion(ctx.tenantId, id, body, ctx.userId),
    }), { route: 'POST /v1/employees/:id/salary-versions', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }

  @Post(':id/bank-accounts')
  async addBank(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.addBankAccount(ctx.tenantId, id, body, ctx.userId));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('POST', `/v1/employees/${id}/bank-accounts`, body), async () => ({
      status: 201,
      body: await this.svc.addBankAccount(ctx.tenantId, id, body, ctx.userId),
    }), { route: 'POST /v1/employees/:id/bank-accounts', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }

  @Post(':id/bank-accounts/:accountId/approve')
  async approveBank(
    @Tenant() ctx: TenantContext,
    @Param('id') id: string,
    @Param('accountId') accountId: string,
  ) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.approveBankAccount(ctx.tenantId, id, accountId, ctx.userId));
  }

  @Get(':id/loans')
  async listLoans(@Tenant() ctx: TenantContext, @Param('id') id: string) {
    requireRoles(ctx, 'hr.view');
    return toJsonSafe(await this.svc.listLoans(ctx.tenantId, id));
  }

  @Post(':id/loans')
  async createLoan(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.createLoan(ctx.tenantId, id, body, ctx.userId));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('POST', `/v1/employees/${id}/loans`, body), async () => ({
      status: 201,
      body: await this.svc.createLoan(ctx.tenantId, id, body, ctx.userId),
    }), { route: 'POST /v1/employees/:id/loans', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }

  @Post(':id/loans/:loanId/close')
  async closeLoan(
    @Tenant() ctx: TenantContext,
    @Param('id') id: string,
    @Param('loanId') loanId: string,
  ) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.closeLoan(ctx.tenantId, id, loanId));
  }

  @Get(':id/reimbursements')
  async listReimb(@Tenant() ctx: TenantContext, @Param('id') id: string) {
    requireRoles(ctx, 'hr.view');
    return toJsonSafe(await this.svc.listReimbursements(ctx.tenantId, id));
  }

  @Post(':id/reimbursements')
  async createReimb(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.createReimbursement(ctx.tenantId, id, body, ctx.userId));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('POST', `/v1/employees/${id}/reimbursements`, body), async () => ({
      status: 201,
      body: await this.svc.createReimbursement(ctx.tenantId, id, body, ctx.userId),
    }), { route: 'POST /v1/employees/:id/reimbursements', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }

  @Get(':id/fbp')
  async listFbp(@Tenant() ctx: TenantContext, @Param('id') id: string) {
    requireRoles(ctx, 'hr.view');
    return toJsonSafe(await this.svc.listFbp(ctx.tenantId, id));
  }

  @Post(':id/fbp')
  async createFbp(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown, @Headers('idempotency-key') key?: string) {
    requireRoles(ctx, 'hr.write');
    if (!key) return toJsonSafe(await this.svc.createFbp(ctx.tenantId, id, body, ctx.userId));
    const r = await this.idem.run(ctx.tenantId, key, IdempotencyService.hashRequest('POST', `/v1/employees/${id}/fbp`, body), async () => ({
      status: 201,
      body: await this.svc.createFbp(ctx.tenantId, id, body, ctx.userId),
    }), { route: 'POST /v1/employees/:id/fbp', actorId: ctx.userId });
    return toJsonSafe(r.body);
  }
}
