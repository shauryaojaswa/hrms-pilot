import { Body, Controller, Get, Inject, Param, Post, Query, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { PrivacyService } from './privacy.service.js';

@Controller('v1/privacy')
@UseGuards(TenantGuard)
export class PrivacyController {
  constructor(@Inject(PrivacyService) private readonly privacy: PrivacyService) {}

  @Get('notices')
  async listNotices(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.privacy.listNotices(context));
  }

  @Post('notices')
  async createNotice(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.privacy.createNotice(context, body));
  }

  @Post('consents')
  async recordConsent(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.privacy.recordConsent(context, body));
  }

  @Get('consents')
  async listConsents(@Tenant() context: TenantContext, @Query('employeeId') employeeId?: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.privacy.listConsents(context, employeeId));
  }

  @Post('consents/withdraw')
  async withdrawConsent(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.privacy.withdrawConsent(context, body));
  }

  @Post('requests')
  async createRequest(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.privacy.createRequest(context, body));
  }

  @Get('requests')
  async listRequests(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.privacy.listRequests(context));
  }

  @Post('requests/:id/resolve')
  async resolveRequest(@Tenant() context: TenantContext, @Param('id') id: string, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.privacy.resolveRequest(context, id, body));
  }

  @Get('employees/:id/hold')
  async hold(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.privacy.hold(context, id));
  }
}