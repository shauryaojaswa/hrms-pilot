import { Module } from '@nestjs/common';
import { TdsDeclarationsController } from './tds-declaration.controller.js';
import { TdsDeclarationsService } from './tds-declaration.service.js';

@Module({
  controllers: [TdsDeclarationsController],
  providers: [TdsDeclarationsService],
})
export class TdsModule {}
