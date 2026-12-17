import { Module } from '@nestjs/common';
import { NotificationsController } from './notifications.controller.js';
import { NotificationService } from './notification.service.js';
import {
  LoggingNotificationTransport,
  NOTIFICATION_TRANSPORT,
} from './notification-transport.js';

@Module({
  controllers: [NotificationsController],
  providers: [
    NotificationService,
    // The seam a real provider plugs into (SES / MSG91 / Gupshup).
    { provide: NOTIFICATION_TRANSPORT, useClass: LoggingNotificationTransport },
  ],
  exports: [NotificationService],
})
export class NotificationsModule {}
