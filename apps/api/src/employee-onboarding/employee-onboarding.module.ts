/**
 * THE EMPLOYEE ONBOARDING MODULE (design §3.7 F7, master prompt B5).
 *
 * Three services, two tables, one direction of dependency:
 *
 *   OnboardingOverrideService  the audited override: who, what, when, why -
 *                              and WHO ELSE agreed
 *   ReadinessService            the checklist and the THREE gates, with the
 *                               override folded into the third one
 *   OnboardingPreflightService  the documents gate as a pre-flight finding,
 *                               so an override is loud before the month runs
 *
 * The module imports the vault, because the checklist is the vault's
 * business and the override is only ever read next to it. Nothing in the
 * vault imports this module: the override has no path back into the
 * documents, and the gates are computed in ONE place.
 *
 * The verification module is imported for ONE reason: the pre-flight needs
 * to know whether a provider exists at all, so it can say "not available"
 * instead of pretending a document is verified. It imports the verifier's
 * interface, never a provider.
 */
import { Module } from '@nestjs/common';
import { DocumentsModule } from '../documents/documents.module.js';
import { VerificationModule } from '../verification/verification.module.js';
import { EmployeeOnboardingController } from './override.controller.js';
import { OnboardingOverrideService } from './override.service.js';
import { OnboardingPreflightController } from './preflight.controller.js';
import { OnboardingPreflightService } from './preflight.service.js';
import { ReadinessService } from './readiness.service.js';

@Module({
  imports: [DocumentsModule, VerificationModule],
  controllers: [EmployeeOnboardingController, OnboardingPreflightController],
  providers: [OnboardingOverrideService, OnboardingPreflightService, ReadinessService],
  exports: [OnboardingOverrideService, OnboardingPreflightService, ReadinessService],
})
export class EmployeeOnboardingModule {}
