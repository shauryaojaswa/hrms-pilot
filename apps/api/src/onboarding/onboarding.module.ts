import { Module } from '@nestjs/common';
import { OnboardingController } from './onboarding.controller.js';
import { OnboardingService } from './onboarding.service.js';
import { AdminModule } from '../admin/admin.module.js';
import { DatabaseModule } from '../db/database.module.js';

@Module({
  imports: [AdminModule, DatabaseModule],
  controllers: [OnboardingController],
  providers: [OnboardingService],
  exports: [OnboardingService],
})
export class OnboardingModule {}