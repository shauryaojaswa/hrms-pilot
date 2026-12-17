import { Module } from '@nestjs/common';
import { ReferenceService } from './reference.service.js';
import {
  LegalEntitiesController,
  WorkLocationsController,
  DepartmentsController,
  DesignationsController,
  ShiftsController,
} from './reference.controller.js';

@Module({
  controllers: [LegalEntitiesController, WorkLocationsController, DepartmentsController, DesignationsController, ShiftsController],
  providers: [ReferenceService],
  exports: [ReferenceService],
})
export class ReferenceModule {}