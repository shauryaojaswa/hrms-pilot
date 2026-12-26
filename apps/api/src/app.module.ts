// Nest's dependency injection reads design:paramtypes metadata, which needs
// reflect-metadata loaded before any decorated class is evaluated. Importing it
// here guarantees it for every consumer of AppModule (tests included).
//
// NOTE FOR AGENTS: add your module to this list; never rewrite this file.
import 'reflect-metadata';
import { Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import { AdminModule } from './admin/admin.module.js';
import { AttendanceModule } from './attendance/attendance.module.js';
import { AuditModule } from './audit/audit.module.js';
import { AuthModule } from './auth/auth.module.js';
import { BankModule } from './bank/bank.module.js';
import { BrandingModule } from './branding/branding.module.js';
import { ComplianceModule } from './compliance/compliance.module.js';
import { DevicesModule } from './devices/devices.module.js';
import { DatabaseModule } from './db/database.module.js';
import { DocumentBulkUploadModule } from './document-bulk-upload/document-bulk-upload.module.js';
import { DocumentsModule } from './documents/documents.module.js';
import { EmployeeOnboardingModule } from './employee-onboarding/employee-onboarding.module.js';
import { EmployeeFieldsModule } from './employee-fields/employee-fields.module.js';
import { EmployeeImportsModule } from './employee-imports/employee-imports.module.js';
import { EmployeesModule } from './employees/employees.module.js';
import { ExportsModule } from './exports/exports.module.js';
import { HealthModule } from './health/health.module.js';
import { IdempotencyModule } from './idempotency/idempotency.module.js';
import { ImportersModule } from './importers/importers.module.js';
import { InvitesModule } from './invites/invites.module.js';
import { LeaveModule } from './leave/leave.module.js';
import { LettersModule } from './letters/letters.module.js';
import { ManagerModule } from './manager/manager.module.js';
import { OnboardingModule } from './onboarding/onboarding.module.js';
import { OperatorModule } from './operator/operator.module.js';
import { PlatformModule } from './platform/platform.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PayrollModule } from './payroll/payroll.module.js';
import { PrivacyModule } from './privacy/privacy.module.js';
import { ReconciliationModule } from './reconciliation/reconciliation.module.js';
import { RateLimitModule } from './ratelimit/rate-limit.module.js';
import { ReleaseModule } from './release/release.module.js';
import { ReportsModule } from './reports/reports.module.js';
import { PayslipsModule } from './payslips/payslips.module.js';
import { PerquisitesModule } from './perquisites/perquisites.module.js';
import { WithholdReleaseModule } from './withhold-release/withhold-release.module.js';
import { ReferenceModule } from './reference/reference.module.js';
import { RulePacksModule } from './rule-packs/rule-packs.module.js';
import { SalaryComponentsModule } from './salary-components/salary-components.module.js';
import { SalaryImportsModule } from './salary-imports/salary-imports.module.js';
import { SelfModule } from './self/self.module.js';
import { TdsModule } from './tds/tds.module.js';
import { ValidationModule } from './validation/validation.module.js';
import { HttpExceptionFilter } from './common/error.filter.js';

@Module({
  imports: [
    AuthModule,
    DatabaseModule,
    OperatorModule,
    PlatformModule,
    HealthModule,
    IdempotencyModule,
    ImportersModule,
    LeaveModule,
    ManagerModule,
    OnboardingModule,
    RulePacksModule,
    PayrollModule,
    PayslipsModule,
    AdminModule,
    AttendanceModule,
    ReferenceModule,
    EmployeesModule,
    EmployeeFieldsModule,
    EmployeeImportsModule,
    SelfModule,
    SalaryComponentsModule,
    SalaryImportsModule,
    InvitesModule,
    TdsModule,
    ExportsModule,
    BankModule,
    BrandingModule,
    ComplianceModule,
    DevicesModule,
    ReconciliationModule,
    PrivacyModule,
    ValidationModule,
    NotificationsModule,
    ReleaseModule,
    ReportsModule,
    AuditModule,
    RateLimitModule,
    DocumentsModule,
    DocumentBulkUploadModule,
    EmployeeOnboardingModule,
    LettersModule,
    PerquisitesModule,
    WithholdReleaseModule,
  ],
  providers: [
    // One filter for every module: a validation mistake is 400, unencoded law
    // is 422, and a genuine failure is 500 with no internals leaked.
    { provide: APP_FILTER, useClass: HttpExceptionFilter },
  ],
})
export class AppModule {}
