// Nest's dependency injection reads design:paramtypes metadata, which needs
// reflect-metadata loaded before any decorated class is evaluated. Importing it
// here guarantees it for every consumer of AppModule (tests included).
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { AuthModule } from './auth/auth.module.js';
import { DatabaseModule } from './db/database.module.js';
import { ExportsModule } from './exports/exports.module.js';
import { HealthModule } from './health/health.module.js';
import { AttendanceModule } from './attendance/attendance.module.js';
import { PayrollModule } from './payroll/payroll.module.js';
import { RulePacksModule } from './rule-packs/rule-packs.module.js';
import { ReferenceModule } from './reference/reference.module.js';
import { EmployeesModule } from './employees/employees.module.js';
import { TdsModule } from './tds/tds.module.js';
import { APP_FILTER } from '@nestjs/core';
import { HttpExceptionFilter } from './common/error.filter.js';

@Module({
  imports: [
    AuthModule,
    DatabaseModule,
    HealthModule,
    RulePacksModule,
    PayrollModule,
    AttendanceModule,
    ReferenceModule,
    EmployeesModule,
    TdsModule,
    ExportsModule,
  ],
  providers: [
    // One filter for every module: a validation mistake is 400, unencoded law
    // is 422, and a genuine failure is 500 with no internals leaked.
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule {}
