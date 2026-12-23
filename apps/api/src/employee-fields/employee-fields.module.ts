/**
 * The employee field definitions module.
 *
 * The service is exported because the employees module validates the custom
 * values against it, and the platform module seeds the system set for a
 * company it creates.
 */
import { Module } from '@nestjs/common';
import { EmployeeFieldsController } from './employee-fields.controller.js';
import { EmployeeFieldsService } from './employee-fields.service.js';

@Module({
  controllers: [EmployeeFieldsController],
  providers: [EmployeeFieldsService],
  exports: [EmployeeFieldsService],
})
export class EmployeeFieldsModule {}
