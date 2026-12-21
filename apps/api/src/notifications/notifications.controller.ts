import { Controller, Inject, Post, ServiceUnavailableException, UseGuards } from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { NotificationService } from './notification.service.js';

@Controller('v1/notifications')
@UseGuards(TenantGuard)
export class NotificationsController {
  constructor(@Inject(NotificationService) private readonly notifications: NotificationService) {}

  /**
   * Worker-side trigger: deliver this tenant's QUEUED notifications.
   *
   * The answer says what happened. `sent` is the number of messages a
   * provider accepted, `failed` the number a provider refused, and `refused`
   * the number the DEPLOYMENT could not send - those stay QUEUED, with the
   * reason on the row.
   *
   * When nothing at all could be sent and the deployment is the reason, the
   * answer is a 503 that names the missing configuration: a deployment that
   * cannot deliver must say so, not answer 200 with a row of zeros.
   */
  @Post('send')
  async send(@Tenant() context: TenantContext): Promise<unknown> {
    requireRoles(context, 'payroll.export');
    const outcome = await this.notifications.drainPending(context.tenantId);
    if (outcome.sent === 0 && outcome.refused > 0) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        message:
          outcome.refusal ?? 'no notification provider is configured: nothing was sent',
        considered: outcome.considered,
        sent: outcome.sent,
        failed: outcome.failed,
        refused: outcome.refused,
      });
    }
    return toJsonSafe(outcome);
  }
}
