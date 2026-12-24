import { Module } from '@nestjs/common';
import { buildNotificationTransport, NOTIFICATION_TRANSPORT } from '../notifications/notification-transport.js';
import { EmployeeInvitesController } from './invites.controller.js';
import { EmployeeJoinController } from './join.controller.js';
import { InvitesService } from './invites.service.js';

/**
 * The employee invite.
 *
 * Two surfaces in one module, because they are two halves of one decision:
 *
 *   * the administrator's side mints and revokes the code, and sees the
 *     state of the account;
 *   * the employee's side redeems the code and starts the sign-in.
 *
 * The session module is global, and so are the database and the rate
 * limiter, so nothing else has to be imported here. The notification
 * transport is bound locally with the same factory as NotificationsModule,
 * so optional invite emails resolve cleanly without importing it.
 */
@Module({
  controllers: [EmployeeInvitesController, EmployeeJoinController],
  providers: [
    InvitesService,
    { provide: NOTIFICATION_TRANSPORT, useFactory: () => buildNotificationTransport() },
  ],
  exports: [InvitesService],
})
export class InvitesModule {}
