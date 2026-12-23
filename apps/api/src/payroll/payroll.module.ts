import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module.js';
import { RulePacksModule } from '../rule-packs/rule-packs.module.js';
import { OneTimeEntriesController } from './one-time-entries.controller.js';
import { OneTimeEntriesService } from './one-time-entries.service.js';
import { PayrollController } from './payroll.controller.js';
import { PayrollService } from './payroll.service.js';
import { SalaryRegisterExportService } from './salary-register-export.js';
import { PerDaySalaryController } from './per-day-salary.controller.js';
import { PerDaySalaryService } from './per-day-salary.service.js';

@Module({
  // RulePacksService is exported by RulePacksModule; payroll resolves the
  // platform + tenant packs through it on every run.
  imports: [RulePacksModule, NotificationsModule],
  controllers: [PayrollController, OneTimeEntriesController, PerDaySalaryController],
  providers: [PayrollService, OneTimeEntriesService, SalaryRegisterExportService, PerDaySalaryService],
})
export class PayrollModule {}
