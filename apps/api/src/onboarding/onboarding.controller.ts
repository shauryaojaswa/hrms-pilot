import { Body, Controller, Get, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { OnboardingService } from './onboarding.service.js';

@Controller('v1/onboarding')
@UseGuards(TenantGuard)
export class OnboardingController {
  constructor(@Inject(OnboardingService) private readonly svc: OnboardingService) {}

  @Get('templates')
  async list(@Tenant() ctx: TenantContext): Promise<unknown> {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.listTemplates(ctx));
  }

  @Get('templates/:id')
  async get(@Tenant() ctx: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.getTemplate(ctx, id));
  }

  @Post('templates')
  async save(@Tenant() ctx: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.saveTemplate(ctx, body));
  }

  @Post('apply')
  async apply(@Tenant() ctx: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.applyTemplate(ctx, body));
  }
}