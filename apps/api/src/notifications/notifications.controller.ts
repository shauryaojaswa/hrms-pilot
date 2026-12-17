import { Controller, Inject, Post, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { NotificationService } from './notification.service.js';

@Controller('v1/notifications')
@UseGuards(TenantGuard)
export class NotificationsController {
  constructor(@Inject(NotificationService) private readonly notifications: NotificationService) {}

  /** Worker-side trigger: deliver this tenant's QUEUED notifications. */
  @Post('send')
  async send(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'payroll.export');
    return toJsonSafe(await this.notifications.sendPending(context.tenantId));
  }
}
