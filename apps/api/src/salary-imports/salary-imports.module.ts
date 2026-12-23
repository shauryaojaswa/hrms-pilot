/**
 * The salary register lane (O5): preview, read and commit.
 *
 * It writes its salary versions through EmployeesService - the same service
 * the manual salary form uses - so an imported version and a typed one are
 * validated, closed and audited the same way.
 */
import { Module } from '@nestjs/common';
import { EmployeesModule } from '../employees/employees.module.js';
import { SalaryImportsController } from './salary-imports.controller.js';
import { SalaryImportsService } from './salary-imports.service.js';

@Module({
  imports: [EmployeesModule],
  controllers: [SalaryImportsController],
  providers: [SalaryImportsService],
  exports: [SalaryImportsService],
})
export class SalaryImportsModule {}
