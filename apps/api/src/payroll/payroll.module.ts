import { Module } from '@nestjs/common';
import { RulePacksModule } from '../rule-packs/rule-packs.module.js';
import { PayrollController } from './payroll.controller.js';
import { PayrollService } from './payroll.service.js';
import { SnapshotAssembler } from './snapshot-assembler.js';

@Module({
  // RulePacksService is exported by RulePacksModule; payroll resolves the
  // platform + tenant packs through it on every run.
  imports: [RulePacksModule],
  controllers: [PayrollController],
  providers: [PayrollService, SnapshotAssembler],
})
export class PayrollModule {}
