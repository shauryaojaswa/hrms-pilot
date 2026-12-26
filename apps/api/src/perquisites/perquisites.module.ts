import { Module } from '@nestjs/common';
import { PerquisitesService } from './perquisites.service.js';
import { PerquisitesController } from './perquisites.controller.js';

@Module({
  controllers: [PerquisitesController],
  providers: [PerquisitesService],
  exports: [PerquisitesService],
})
export class PerquisitesModule {}
