import { Body, Controller, Get, Inject, Param, Patch, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { ReferenceService } from './reference.service.js';

@Controller('v1/legal-entities')
@UseGuards(TenantGuard)
export class LegalEntitiesController {
  constructor(@Inject(ReferenceService) private readonly svc: ReferenceService) {}
  @Get()
  async list(@Tenant() ctx: TenantContext) {
    const items = await this.svc.listLegalEntities(ctx.tenantId);
    return toJsonSafe({ items });
  }
  @Post()
  async create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.createLegalEntity(ctx.tenantId, body));
  }
  @Patch(':id')
  async update(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.updateLegalEntity(ctx.tenantId, id, body));
  }
}

@Controller('v1/work-locations')
@UseGuards(TenantGuard)
export class WorkLocationsController {
  constructor(@Inject(ReferenceService) private readonly svc: ReferenceService) {}
  @Get()
  async list(@Tenant() ctx: TenantContext) {
    const items = await this.svc.listWorkLocations(ctx.tenantId);
    return toJsonSafe({ items });
  }
  @Post()
  async create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.createWorkLocation(ctx.tenantId, body));
  }
  @Patch(':id')
  async update(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.updateWorkLocation(ctx.tenantId, id, body));
  }
}

@Controller('v1/departments')
@UseGuards(TenantGuard)
export class DepartmentsController {
  constructor(@Inject(ReferenceService) private readonly svc: ReferenceService) {}
  @Get()
  async list(@Tenant() ctx: TenantContext) {
    const items = await this.svc.listDepartments(ctx.tenantId);
    return toJsonSafe({ items });
  }
  @Post()
  async create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.createDepartment(ctx.tenantId, body));
  }
  @Patch(':id')
  async update(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.updateDepartment(ctx.tenantId, id, body));
  }
}

@Controller('v1/designations')
@UseGuards(TenantGuard)
export class DesignationsController {
  constructor(@Inject(ReferenceService) private readonly svc: ReferenceService) {}
  @Get()
  async list(@Tenant() ctx: TenantContext) {
    const items = await this.svc.listDesignations(ctx.tenantId);
    return toJsonSafe({ items });
  }
  @Post()
  async create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.createDesignation(ctx.tenantId, body));
  }
  @Patch(':id')
  async update(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.updateDesignation(ctx.tenantId, id, body));
  }
}

@Controller('v1/shifts')
@UseGuards(TenantGuard)
export class ShiftsController {
  constructor(@Inject(ReferenceService) private readonly svc: ReferenceService) {}
  @Get()
  async list(@Tenant() ctx: TenantContext) {
    const items = await this.svc.listShifts(ctx.tenantId);
    return toJsonSafe({ items });
  }
  @Post()
  async create(@Tenant() ctx: TenantContext, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.createShift(ctx.tenantId, body));
  }
  @Patch(':id')
  async update(@Tenant() ctx: TenantContext, @Param('id') id: string, @Body() body: unknown) {
    requireRoles(ctx, 'hr.write');
    return toJsonSafe(await this.svc.updateShift(ctx.tenantId, id, body));
  }
}