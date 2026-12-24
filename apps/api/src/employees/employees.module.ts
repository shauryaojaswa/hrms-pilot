import { Module } from '@nestjs/common';
import { EmployeesController } from './employees.controller.js';
import { EmployeesService } from './employees.service.js';
import { EmployeeCodePolicyController } from './employee-code-policy.controller.js';

@Module({
  controllers: [EmployeesController, EmployeeCodePolicyController],
  providers: [EmployeesService],
  exports: [EmployeesService],
})
export class EmployeesModule {}
