import { Body, Controller, Get, Inject, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { DevicesService } from './devices.service.js';

@Controller('v1/devices')
@UseGuards(TenantGuard)
export class DevicesController {
  constructor(@Inject(DevicesService) private readonly devices: DevicesService) {}

  @Post()
  async register(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.devices.register(context, body));
  }

  @Get()
  async list(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.devices.list(context));
  }

  @Post(':id/revoke')
  async revoke(@Tenant() context: TenantContext, @Param('id') id: string): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.devices.revoke(context, id));
  }

  @Post('punches')
  async ingest(@Tenant() context: TenantContext, @Body() body: any, @Req() req: Request): Promise<unknown> {
    const cred = body?.credential ?? req.header('x-device-credential');
    return toJsonSafe(await this.devices.ingest(context, { ...body, credential: cred, _credential: cred }));
  }

  @Post(':id/punches')
  async ingestForDevice(@Tenant() context: TenantContext, @Param('id') id: string, @Body() body: any, @Req() req: Request): Promise<unknown> {
    const cred = body?.credential ?? req.header('x-device-credential');
    const payload = { ...body, deviceId: id, credential: cred, _credential: cred };
    return toJsonSafe(await this.devices.ingest(context, payload));
  }

  @Post('csv')
  async csv(@Tenant() context: TenantContext, @Body() body: any): Promise<unknown> {
    requireRoles(context, 'hr.write');
    return toJsonSafe(await this.devices.ingestCsv(context, body));
  }

  @Get('monitoring')
  async monitoring(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'hr.view');
    return toJsonSafe(await this.devices.monitoring(context));
  }
}
