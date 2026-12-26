import { Module } from '@nestjs/common';
import { WithholdReleaseService } from './withhold-release.service.js';
import { WithholdReleaseController } from './withhold-release.controller.js';

@Module({
  controllers: [WithholdReleaseController],
  providers: [WithholdReleaseService],
  exports: [WithholdReleaseService],
})
export class WithholdReleaseModule {}
