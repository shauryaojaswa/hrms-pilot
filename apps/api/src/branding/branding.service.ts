/**
 * The tenant's branding: the logo the admin sees and the logo the employee
 * sees.
 *
 * TWO ENDS, ONE MARK. The admin end and the employee end are the same shell
 * in the web app, so one provider in the shell covers both - and the logo a
 * payroll officer sees is the logo the employee sees on their own payslip.
 * The design says so plainly: "the logo renders on the admin end and on the
 * employee end", and the shell is where both ends meet.
 *
 * PER TENANT, ALWAYS. The logo belongs to the tenant that uploaded it. It
 * lives under the tenant's own prefix in the object store and in the tenant's
 * own row in `tenant_settings`, and the row-level security of that table is
 * enabled AND forced - so a tenant's logo is not merely hidden from another
 * tenant's screens, it is not reachable by another tenant's query.
 *
 * WHERE THE REFERENCE LIVES, AND WHY NOT A NEW TABLE
 *
 * `tenant_settings` already exists with RLS enabled and forced, and it is the
 * repo's convention for a tenant-scoped value that changes over time: the
 * value is effective-dated (`valid_from` / `valid_to`) and the recording is
 * dated (`recorded_at` / `recorded_until`), exactly as a salary version and a
 * tax declaration are. A logo is that shape: there is one current logo, and
 * a replaced one is closed rather than overwritten. So the logo reference is
 * a `tenant_settings` row under the key `branding.logo`, its value holding
 * the object key, the content type, the size, the dimensions and the hash.
 *
 * A new table was considered and rejected: it would have added a table to the
 * isolation proof's expected count (a file four other lanes are editing at
 * the same time), needed a migration number from a range other lanes are
 * taking, and bought a typed column or two over a JSON value the tenant's own
 * settings table already carries.
 */
import { createHash } from 'node:crypto';
import { BadRequestException, ForbiddenException, Inject, Injectable, NotFoundException } from '@nestjs/common';
import type { TenantDocumentStore, StoredObject } from '../release/s3-document-store.js';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import type { TenantContext } from '../tenancy/tenant-context.js';
import {
  BRANDING_NAME_PREFIX,
  BRANDING_STORE,
} from './branding.store.js';
import {
  LogoRejected,
  assertDeclaredTypeMatches,
  inspectLogo,
  safeLogoFileName,
} from './logo-image.js';

/** The key the logo's reference is stored under. */
const BRANDING_KEY = 'branding.logo';

export interface BrandingLogo {
  /** The object name inside the tenant's own prefix. */
  readonly name: string;
  /** The full object key, tenant prefix included. */
  readonly key: string;
  /** The name the file was uploaded under. */
  readonly fileName: string;
  readonly contentType: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly width: number;
  readonly height: number;
  readonly uploadedAt: string;
}

export interface Branding {
  /** The tenant's own name - the mark's fallback when there is no logo. */
  readonly tenantName: string;
  readonly logo: BrandingLogo | null;
}

@Injectable()
export class BrandingService {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(BRANDING_STORE) private readonly store: TenantDocumentStore,
  ) {}

  /**
   * The tenant's branding.
   *
   * Readable by ANY principal of the tenant - an employee looking at their
   * own payslip has to see their employer's logo, exactly as the admin does.
   * There is no role check here on purpose: the logo is not tenant data, it
   * is the tenant's face.
   */
  async current(context: TenantContext): Promise<Branding> {
    return this.db.withTenant(context.tenantId, async (client) => {
      const tenant = await client.query<{ name: string }>(
        `SELECT name FROM tenants WHERE id = $1`,
        [context.tenantId],
      );
      const row = await client.query<{ value: any; recorded_at: Date | string }>(
        `SELECT value, recorded_at
           FROM tenant_settings
          WHERE tenant_id = $1
            AND key = $2
            AND recorded_until IS NULL
            AND valid_to IS NULL
            AND valid_from <= current_date
          ORDER BY recorded_at DESC
          LIMIT 1`,
        [context.tenantId, BRANDING_KEY],
      );
      const current = row.rows[0];
      return {
        tenantName: tenant.rows[0]?.name ?? 'hrlance',
        logo: current ? this.readLogo(current.value, current.recorded_at) : null,
      };
    });
  }

  /** The bytes of the tenant's logo, or null when there is none. */
  async logoBytes(context: TenantContext): Promise<{ body: Buffer; contentType: string } | null> {
    const branding = await this.current(context);
    if (!branding.logo) return null;
    const stored = await this.store.get(context.tenantId, branding.logo.name);
    return { body: stored.body, contentType: stored.contentType ?? branding.logo.contentType };
  }

  /**
   * The tenant's logo, replaced.
   *
   * The file is checked BEFORE a byte of it is stored (see logo-image.ts): a
   * real image, a sane size, sane dimensions and a name that cannot climb
   * out of the tenant's prefix. A file that fails any of those is REFUSED -
   * nothing is stored, nothing is written, and the tenant's current logo
   * stays exactly as it was.
   *
   * The write needs `hr.write` and an unrestricted scope: a logo is a
   * tenant-wide setting, so it is not something an entity-scoped payroll
   * manager may change for the whole tenant. It is audited in the same
   * transaction as the row it describes.
   */
  async uploadLogo(
    context: TenantContext,
    file: { buffer?: Buffer; originalname?: string; mimetype?: string } | undefined,
  ): Promise<Branding> {
    this.requireTenantAdmin(context);

    const bytes = file?.buffer;
    let image;
    let fileName: string;
    try {
      image = inspectLogo(bytes as Buffer);
      assertDeclaredTypeMatches(file?.mimetype, image.contentType);
      fileName = safeLogoFileName(file?.originalname ?? 'logo.png');
    } catch (error) {
      if (error instanceof LogoRejected) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }

    const name = `${BRANDING_NAME_PREFIX}${fileName}`;
    const sha256 = createHash('sha256').update(bytes!).digest('hex');

    // The bytes first, then the row: the ROW is the truth. An object with no
    // row is an orphan in the tenant's own prefix, never a logo on a screen.
    let stored: StoredObject;
    try {
      stored = await this.store.put(context.tenantId, name, bytes!, image.contentType);
    } catch (error) {
      if (error instanceof BadRequestException || error instanceof ForbiddenException) throw error;
      throw error;
    }

    const value = {
      logo: {
        name,
        key: stored.key,
        fileName,
        contentType: image.contentType,
        sha256,
        sizeBytes: bytes!.length,
        width: image.width,
        height: image.height,
      },
    };

    await this.db.withTenant(context.tenantId, async (client) => {
      // The previous logo is CLOSED, not overwritten: the settings row is
      // effective-dated, and a closed row is the history of what the logo was.
      await client.query(
        `UPDATE tenant_settings
            SET valid_to = CASE WHEN valid_from < current_date THEN current_date - 1 ELSE current_date END,
                recorded_until = now()
          WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL AND valid_to IS NULL`,
        [context.tenantId, BRANDING_KEY],
      );
      await client.query(
        `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, recorded_at, created_by)
         VALUES ($1, $2, $3::jsonb, current_date, clock_timestamp(), $4)`,
        [context.tenantId, BRANDING_KEY, JSON.stringify(value), context.userId],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'branding.logo.uploaded',
        entity: 'tenant_branding',
        entityId: BRANDING_KEY,
        before: null,
        after: {
          fileName,
          key: stored.key,
          contentType: image.contentType,
          sizeBytes: bytes!.length,
          width: image.width,
          height: image.height,
          sha256,
        },
      });
    });

    return this.current(context);
  }

  /**
   * The tenant's logo, removed.
   *
   * The settings row is closed - the same temporal convention a replaced logo
   * follows - so the tenant's screens fall back to the tenant's name. The
   * bytes stay in the bucket: the store this product has cannot delete, and
   * an object nobody can reach is cheaper than a store with a second client.
   */
  async removeLogo(context: TenantContext): Promise<Branding> {
    this.requireTenantAdmin(context);
    await this.db.withTenant(context.tenantId, async (client) => {
      await client.query(
        `UPDATE tenant_settings
            SET valid_to = CASE WHEN valid_from < current_date THEN current_date - 1 ELSE current_date END,
                recorded_until = now()
          WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL AND valid_to IS NULL`,
        [context.tenantId, BRANDING_KEY],
      );
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'branding.logo.removed',
        entity: 'tenant_branding',
        entityId: BRANDING_KEY,
        before: null,
        after: { removed: true },
      });
    });
    return this.current(context);
  }

  /** The logo on a tenant's screens, or a 404 when there is none. */
  async requireLogoBytes(context: TenantContext): Promise<{ body: Buffer; contentType: string }> {
    const bytes = await this.logoBytes(context);
    if (!bytes) throw new NotFoundException('this tenant has no logo');
    return bytes;
  }

  /**
   * A tenant administrator, in the current role model: a user holding
   * `hr.write` with NO employee binding and NO entity binding (unrestricted
   * scope). There is no dedicated "tenant admin" role in the product, so this
   * is the honest equivalent - the same rule the tenant administration API
   * applies.
   */
  private requireTenantAdmin(context: TenantContext): void {
    if (!context.roles.includes('hr.write')) {
      throw new ForbiddenException('Missing role(s): hr.write');
    }
    if (context.employeeId || (Array.isArray(context.entityIds) && context.entityIds.length > 0)) {
      throw new ForbiddenException('changing the tenant branding requires an unrestricted scope');
    }
  }

  private readLogo(value: any, recordedAt: Date | string): BrandingLogo | null {
    const logo = value?.logo;
    if (!logo || typeof logo !== 'object') return null;
    return {
      name: String(logo.name),
      key: String(logo.key ?? ''),
      fileName: String(logo.fileName ?? ''),
      contentType: String(logo.contentType ?? 'application/octet-stream'),
      sha256: String(logo.sha256 ?? ''),
      sizeBytes: Number(logo.sizeBytes ?? 0),
      width: Number(logo.width ?? 0),
      height: Number(logo.height ?? 0),
      uploadedAt:
        recordedAt instanceof Date ? recordedAt.toISOString() : String(recordedAt ?? ''),
    };
  }
}
