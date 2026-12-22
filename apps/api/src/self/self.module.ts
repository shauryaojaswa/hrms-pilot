import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { EmployeeOnboardingModule } from '../employee-onboarding/employee-onboarding.module.js';
import { LettersModule } from '../letters/letters.module.js';
import { SelfController } from './self.controller.js';
import { SelfDocumentsController } from './self-documents.controller.js';
import { SelfLeaveController } from './self-leave.controller.js';
import { SelfLettersController } from './self-letters.controller.js';
import { SelfPrincipalGuard } from './self-principal.guard.js';
import { SelfService } from './self.service.js';

@Module({
  // The vault writes the employee's documents, the onboarding module computes
  // the three gates for the employee's own view, and the letters module
  // serves the employee's own offer letters.
  imports: [DocumentsModule, EmployeeOnboardingModule, LettersModule],
  controllers: [SelfController, SelfDocumentsController, SelfLeaveController, SelfLettersController],
  providers: [SelfService, SelfPrincipalGuard],
  exports: [SelfService, SelfPrincipalGuard],
})
export class SelfModule {}
