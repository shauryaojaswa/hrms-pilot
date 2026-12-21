import { Module } from '@nestjs/common';
import { BrandingController } from './branding.controller.js';
import { BrandingService } from './branding.service.js';
import { BRANDING_STORE, resolveBrandingStore } from './branding.store.js';

@Module({
  controllers: [BrandingController],
  providers: [
    BrandingService,
    {
      provide: BRANDING_STORE,
      useFactory: resolveBrandingStore,
    },
  ],
  exports: [BrandingService],
})
export class BrandingModule {}
