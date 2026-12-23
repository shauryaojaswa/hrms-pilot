/**
 * The salary component catalogue module (O5).
 *
 * The service is exported because the payroll and onboarding surfaces will
 * read a company's component vocabulary from it - it is the one place that
 * knows which version of a code is effective on a date.
 *
 * DatabaseModule and IdempotencyModule are global, so there is nothing to
 * import here.
 */
import { Module } from '@nestjs/common';
import { SalaryComponentsController } from './salary-components.controller.js';
import { SalaryComponentsService } from './salary-components.service.js';

@Module({
  controllers: [SalaryComponentsController],
  providers: [SalaryComponentsService],
  exports: [SalaryComponentsService],
})
export class SalaryComponentsModule {}
