import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller.js';
import { NotificationService } from './notification.service.js';
import { buildNotificationTransport, NOTIFICATION_TRANSPORT } from './notification-transport.js';

@Module({
  controllers: [NotificationsController],
  providers: [
    NotificationService,
    // The seam a real provider plugs into (SES / MSG91 / Gupshup / SMTP).
    //
    // The DEFAULT is the transport that refuses: a deployment without a
    // provider says "not configured" - loudly, on every message, with the
    // configuration that is missing - instead of reporting deliveries that
    // never happened. The logging transport used to be bound here as well,
    // and it returned a provider message id for every message, so every
    // notification was recorded as SENT and nothing was ever sent.
    { provide: NOTIFICATION_TRANSPORT, useFactory: () => buildNotificationTransport() },
  ],
  exports: [NotificationService],
})
export class NotificationsModule {}
