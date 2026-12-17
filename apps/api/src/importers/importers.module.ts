import { Module } from '@nestjs/common';
import { ImportersController } from './importers.controller.js';
import { ImportersService } from './importers.service.js';

@Module({
  controllers: [ImportersController],
  providers: [ImportersService],
})
export class ImportersModule {}
