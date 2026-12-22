import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Patch,
  Post,
  Put,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { toJsonSafe } from '../common/serialize.js';
import { TenantGuard, requireRoles } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { NotificationService } from './notification.service.js';
import { NotificationPreferencesService } from './notification-preferences.js';
import { NotificationDispatcher } from './notification-dispatcher.js';
import {
  NOTIFICATION_CATEGORIES,
  type NotificationCategory,
  type NotificationPayload,
} from './notification-templates.js';
import type { NotificationChannel } from './notification-transport.js';
import type { NotificationTiming } from './notification-preferences.js';

/** The roles that may tell a person something through this endpoint. */
const DISPATCH_ROLES = ['hr.write', 'payroll.run', 'payroll.approve', 'payroll.export'];

@Controller('v1/notifications')
@UseGuards(TenantGuard)
export class NotificationsController {
  constructor(
    @Inject(NotificationService) private readonly notifications: NotificationService,
    @Inject(NotificationPreferencesService)
    private readonly preferences: NotificationPreferencesService,
    @Inject(NotificationDispatcher) private readonly dispatcher: NotificationDispatcher,
  ) {}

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

  /**
   * The caller's own notification preferences.
   *
   * No role is required: this is a person reading their own settings, and a
   * person with no roles at all still has preferences.
   */
  @Get('preferences')
  async readPreferences(@Tenant() context: TenantContext): Promise<unknown> {
    const preferences = await this.preferences.read(context.tenantId, context.userId);
    return toJsonSafe({
      items: this.preferences.toView(preferences),
      categories: NOTIFICATION_CATEGORIES,
    });
  }

  /**
   * Change the caller's own notification preferences.
   *
   * A category that is turned off here is not sent, whatever happens in the
   * product - that is the whole point of the endpoint.
   */
  @Patch('preferences')
  async writePreferences(
    @Tenant() context: TenantContext,
    @Body() body: {
      preferences?: {
        category: string;
        enabled?: boolean;
        channel?: string;
        when?: string;
      }[];
    },
  ): Promise<unknown> {
    return this.applyPreferences(context, body);
  }

  /** The same change, for a client that speaks PUT. */
  @Put('preferences')
  async replacePreferences(
    @Tenant() context: TenantContext,
    @Body() body: {
      preferences?: {
        category: string;
        enabled?: boolean;
        channel?: string;
        when?: string;
      }[];
    },
  ): Promise<unknown> {
    return this.applyPreferences(context, body);
  }

  private async applyPreferences(
    context: TenantContext,
    body: {
      preferences?: {
        category: string;
        enabled?: boolean;
        channel?: string;
        when?: string;
      }[];
    },
  ): Promise<unknown> {
    const raw = Array.isArray(body?.preferences) ? body.preferences : [];
    const changes = raw.map((entry) => ({
      category: entry.category as NotificationCategory,
      enabled: typeof entry.enabled === 'boolean' ? entry.enabled : undefined,
      channel: entry.channel as NotificationChannel | undefined,
      when: entry.when as NotificationTiming | undefined,
    }));
    const preferences = await this.preferences.write(context.tenantId, context.userId, changes);
    return toJsonSafe({
      items: this.preferences.toView(preferences),
      categories: NOTIFICATION_CATEGORIES,
    });
  }

  /**
   * Queue one templated message for one person.
   *
   * This is the door for a producer that lives in another module (payroll,
   * release, documents, tax): the message text is a TEMPLATE, chosen by
   * category - the caller never writes the words - and the person's own
   * preferences decide whether it goes at all.
   *
   * The message is queued ONCE: the same category, subject and event always
   * land on the same outbox row.
   */
  @Post('dispatch')
  async dispatch(
    @Tenant() context: TenantContext,
    @Body()
    body: {
      category?: string;
      recipientUserId?: string;
      employeeId?: string;
      subjectId?: string;
      event?: string;
      payload?: NotificationPayload;
    },
  ): Promise<unknown> {
    if (!DISPATCH_ROLES.some((role) => context.roles.includes(role))) {
      throw new ForbiddenException(`Missing role(s): one of ${DISPATCH_ROLES.join(', ')}`);
    }
    const category = body?.category as NotificationCategory;
    if (!NOTIFICATION_CATEGORIES.includes(category)) {
      throw new BadRequestException(
        `category must be one of: ${NOTIFICATION_CATEGORIES.join(', ')}`,
      );
    }
    if (!body?.subjectId || typeof body.subjectId !== 'string') {
      throw new BadRequestException('subjectId is required');
    }
    if (!body?.payload || typeof body.payload !== 'object') {
      throw new BadRequestException('payload is required');
    }
    if (!body.recipientUserId && !body.employeeId) {
      throw new BadRequestException('recipientUserId or employeeId is required');
    }
    const outcome = body.employeeId
      ? await this.dispatcher.dispatchToEmployee({
          tenantId: context.tenantId,
          employeeId: body.employeeId,
          category,
          subjectId: body.subjectId,
          event: body.event ?? null,
          payload: body.payload,
        })
      : await this.dispatcher.dispatch({
          tenantId: context.tenantId,
          category,
          recipientUserId: body.recipientUserId!,
          subjectId: body.subjectId,
          event: body.event ?? null,
          payload: body.payload,
        });
    return toJsonSafe(outcome);
  }
}
