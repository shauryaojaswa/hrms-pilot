import { Module } from '@nestjs/common';
import { PlatformController } from './platform.controller.js';
import { PlatformService } from './platform.service.js';
import { OnboardingModule } from '../onboarding/onboarding.module.js';
import { DocumentsModule } from '../documents/documents.module.js';

/**
 * Platform administration. It reuses the tenant's own onboarding service to
 * apply a starter kit, so a company created here is indistinguishable from
 * one an administrator set up by hand.
 */
@Module({
  imports: [OnboardingModule, DocumentsModule],
  controllers: [PlatformController],
  providers: [PlatformService],
})
export class PlatformModule {}
