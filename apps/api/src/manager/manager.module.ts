import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { LeaveModule } from '../leave/leave.module.js';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { AttendanceService } from '../attendance/attendance.service.js';
import { ManagerController } from './manager.controller.js';
import { ManagerService } from './manager.service.js';

@Module({
  imports: [AuthModule, LeaveModule, NotificationsModule],
  controllers: [ManagerController],
  providers: [
    ManagerService,
    // The attendance module does NOT export its service, and this lane may
    // not edit that file. Declaring the service here gives the manager the
    // attendance decisions it needs - the service is stateless (it holds the
    // database gateway and nothing else), so a second instance in this
    // module's context changes nothing.
    //
    // When the attendance module exports its service, this line can go.
    AttendanceService,
  ],
  exports: [ManagerService],
})
export class ManagerModule {}
