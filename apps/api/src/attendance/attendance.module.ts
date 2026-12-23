import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { AttendanceController } from './attendance.controller.js';
import { AttendanceRegisterController } from './attendance-register.controller.js';
import { SummaryAttendancePreviewController } from './summary-preview.controller.js';
import { AttendanceService } from './attendance.service.js';

@Module({
  imports: [AuthModule],
  controllers: [AttendanceController, AttendanceRegisterController, SummaryAttendancePreviewController],
  providers: [AttendanceService],
})
export class AttendanceModule {}
