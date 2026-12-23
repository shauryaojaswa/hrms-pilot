import { Module } from '@nestjs/common';
import { EmployeesModule } from '../employees/employees.module.js';
import { EmployeeImportsController } from './employee-imports.controller.js';
import { EmployeeImportsService } from './employee-imports.service.js';

/**
 * The onboarding workbook lane: preview, commit and the two exports.
 *
 * It writes its employees through EmployeesService - the same service the
 * manual form uses - so an imported employee and a typed one are the same
 * employee, validated the same way.
 */
@Module({
  imports: [EmployeesModule],
  controllers: [EmployeeImportsController],
  providers: [EmployeeImportsService],
  exports: [EmployeeImportsService],
})
export class EmployeeImportsModule {}
