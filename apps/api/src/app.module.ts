// Nest's dependency injection reads design:paramtypes metadata, which needs
// reflect-metadata loaded before any decorated class is evaluated. Importing it
// here guarantees it for every consumer of AppModule (tests included).
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { DatabaseModule } from './db/database.module.js';
import { HealthModule } from './health/health.module.js';
import { PayrollModule } from './payroll/payroll.module.js';
import { RulePacksModule } from './rule-packs/rule-packs.module.js';

@Module({
  imports: [DatabaseModule, HealthModule, RulePacksModule, PayrollModule],
})
export class AppModule {}
