/**
 * The tenant's branding, over HTTP.
 *
 *   GET    /v1/branding         - the branding (any principal of the tenant:
 *                                 the admin AND the employee read it)
 *   GET    /v1/branding/logo    - the logo's bytes
 *   PUT    /v1/branding/logo    - upload a logo (hr.write, unrestricted)
 *   DELETE /v1/branding/logo    - remove the logo (hr.write, unrestricted)
 *
 * The READ is deliberately open to every principal of the tenant: an
 * employee looking at their own payslip has to see their employer's logo
 * exactly as the admin does. The WRITE is a tenant-wide setting, so it needs
 * `hr.write` and an unrestricted scope.
 */
import {
  Controller,
  Delete,
  Get,
  Inject,
  Put,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { TenantGuard } from '../tenancy/tenant.guard.js';
import { Tenant } from '../tenancy/tenant.decorator.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import { BrandingService } from './branding.service.js';
import { MAX_LOGO_BYTES } from './logo-image.js';

/**
 * The most a logo may weigh on the way in.
 *
 * The service refuses anything bigger anyway; this bound stops a huge upload
 * being held in memory before anyone has looked at it.
 */
const MAX_LOGO_UPLOAD = 2 * 1024 * 1024;

@Controller('v1/branding')
@UseGuards(TenantGuard)
export class BrandingController {
  constructor(@Inject(BrandingService) private readonly branding: BrandingService) {}

  @Get()
  async current(@Tenant() context: TenantContext): Promise<unknown> {
    return this.branding.current(context);
  }

  @Get('logo')
  async logo(@Tenant() context: TenantContext, @Res() response: Response): Promise<void> {
    const { body, contentType } = await this.branding.requireLogoBytes(context);
    response
      .status(200)
      .type(contentType)
      .setHeader('content-length', String(body.length))
      .setHeader('cache-control', 'no-store')
      .send(body);
  }

  @Put('logo')
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: MAX_LOGO_UPLOAD } }))
  async upload(
    @Tenant() context: TenantContext,
    @UploadedFile() file?: { buffer: Buffer; originalname?: string; mimetype?: string },
  ): Promise<unknown> {
    return this.branding.uploadLogo(context, file);
  }

  @Delete('logo')
  async remove(@Tenant() context: TenantContext): Promise<unknown> {
    return this.branding.removeLogo(context);
  }
}

/** The largest a logo may be - re-exported for the tests that check it. */
export { MAX_LOGO_BYTES };
