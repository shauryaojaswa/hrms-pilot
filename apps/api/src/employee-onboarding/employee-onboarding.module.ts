/**
 * THE EMPLOYEE ONBOARDING MODULE (design §3.7 F7).
 *
 * Two services, one table, one direction of dependency:
 *
 *   OnboardingOverrideService  the audited override: who, what, when, why
 *   ReadinessService            the checklist and the THREE gates, with the
 *                               override folded into the third one
 *
 * The module imports the vault, because the checklist is the vault's
 * business and the override is only ever read next to it. Nothing in the
 * vault imports this module: the override has no path back into the
 * documents, and the gates are computed in ONE place.
 */
import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { EmployeeOnboardingController } from './override.controller.js';
import { OnboardingOverrideService } from './override.service.js';
import { ReadinessService } from './readiness.service.js';

@Module({
  imports: [DocumentsModule],
  controllers: [EmployeeOnboardingController],
  providers: [OnboardingOverrideService, ReadinessService],
  exports: [OnboardingOverrideService, ReadinessService],
})
export class EmployeeOnboardingModule {}
