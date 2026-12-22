import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { RulePacksModule } from '../rule-packs/rule-packs.module.js';
import { PayrollController } from './payroll.controller.js';
import { PayrollService } from './payroll.service.js';

@Module({
  // RulePacksService is exported by RulePacksModule; payroll resolves the
  // platform + tenant packs through it on every run.
  imports: [RulePacksModule, NotificationsModule],
  controllers: [PayrollController],
  providers: [PayrollService],
})
export class PayrollModule {}
