import { Body, Controller, Delete, Get, Inject, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { AdminService } from './admin.service.js';

@Controller('v1/admin')
@UseGuards(TenantGuard)
export class AdminController {
  constructor(@Inject(AdminService) private readonly admin: AdminService) {}

  @Get('users')
  async listUsers(@Tenant() context: TenantContext): Promise<unknown> {
    // deny-by-default: service also enforces, but guard-level role check first.
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.admin.listUsers(context));
  }

  @Post('users')
  async bindUser(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.admin.bindUser(context, body));
  }

  @Patch('users/:userId')
  async patchUser(@Tenant() context: TenantContext, @Param('userId') userId: string, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.admin.patchUser(context, userId, body));
  }

  @Delete('users/:userId')
  async deleteUser(@Tenant() context: TenantContext, @Param('userId') userId: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.admin.deleteUser(context, userId));
  }

  @Get('feature-flags')
  async getFlags(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.admin.getFeatureFlags(context));
  }

  @Patch('feature-flags')
  async patchFlags(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.admin.patchFeatureFlags(context, body));
  }
}
