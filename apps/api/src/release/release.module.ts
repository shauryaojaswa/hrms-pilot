import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { PayslipService } from '../payslips/payslip.service.js';
import { ReleaseController } from './release.controller.js';
import { ReleaseService } from './release.service.js';

@Module({
  imports: [NotificationsModule],
  controllers: [ReleaseController],
  providers: [PayslipService, ReleaseService],
  exports: [ReleaseService],
})
export class ReleaseModule {}
