import { Module } from '@nestjs/common';
import { EmployeeOnboardingModule } from '../employee-onboarding/employee-onboarding.module.js';
import { ValidationController } from './validation.controller.js';
import { ValidationService } from './validation.service.js';

@Module({
  // The documents gate (DOCUMENTS_INCOMPLETE) is computed by the onboarding
  // module, so the pre-flight report reads its findings from there rather
  // than keeping a second idea of what "complete" means.
  imports: [EmployeeOnboardingModule],
  controllers: [ValidationController],
  providers: [ValidationService],
  exports: [ValidationService],
})
export class ValidationModule {}