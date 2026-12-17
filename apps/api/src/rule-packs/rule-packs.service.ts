/**
 * Rule-packs: platform law (compiled into the engine) + tenant overrides (in the
 * database).
 *
 * A tenant pack REPLACES the platform pack with the same key
 * (code + state + local body) rather than competing with it — otherwise the
 * engine's "latest effective date wins" rule would make the outcome depend on
 * version strings, which is not a governance model.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  VERIFIED_RULE_PACKS,
  type RulePack,
  type RulePackCode,
} from '@hrms/payroll-engine';
import { isUuid } from '../common/validation.js';
import { DatabaseService } from '../db/database.service.js';

interface RulePackRow {
  code: string;
  state: string | null;
  local_body: string | null;
  version: string;
  effective_from: string;
  effective_to: string | null;
  payload: unknown;
  notes: string[] | null;
}

/**
 * JSON stores paise as decimal strings; the engine needs bigint. Every field
 * whose name ends in "Paise" is money, so the conversion is mechanical and
 * total — a pack loaded from the database is indistinguishable from one
 * compiled into the engine.
 */
export function normalizePayload(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizePayload);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (key.endsWith('Paise') && typeof item === 'string' && /^-?\d+$/.test(item)) {
        out[key] = BigInt(item);
      } else {
        out[key] = normalizePayload(item);
      }
    }
    return out;
  }
  return value;
}

export function rowToPack(row: RulePackRow): RulePack {
  return {
    code: row.code as RulePackCode,
    version: row.version,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    state: row.state,
    localBody: row.local_body,
    notes: row.notes ?? [],
    payload: normalizePayload(row.payload),
  } as RulePack;
}

export function packKey(pack: {
  code: string;
  state: string | null;
  localBody: string | null;
}): string {
  return `${pack.code}|${pack.state ?? ''}|${pack.localBody ?? ''}`;
}

/** Tenant packs replace the platform pack with the same key. */
export function mergeRulePacks(
  platform: readonly RulePack[],
  tenant: readonly RulePack[],
): RulePack[] {
  if (tenant.length === 0) return [...platform];
  const overridden = new Set(tenant.map(packKey));
  return [...platform.filter((pack) => !overridden.has(packKey(pack))), ...tenant];
}

@Injectable()
export class RulePacksService {
  /**
   * Effective packs per tenant, cached for a few seconds.
   *
   * The platform law is compiled in; only the tenant's own packs come from the
   * database, and they change a handful of times a year. Reading them on every
   * payroll request held a pool connection for a query that almost always
   * returned the same rows.
   */
  private readonly packCache = new Map<string, { at: number; packs: RulePack[] }>();
  private static readonly CACHE_MS = 5_000;

  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** Every pack that could apply to this tenant, platform + tenant overrides. */
  async effective(
    tenantId: string,
    filter: { code?: string; state?: string | null } = {},
  ): Promise<RulePack[]> {
    const cached = this.packCache.get(tenantId);
    if (cached && Date.now() - cached.at < RulePacksService.CACHE_MS) {
      return applyFilter(cached.packs, filter);
    }
    const tenantPacks = await this.db.withTenant(tenantId, async (client) => {
      const conditions: string[] = ["status = 'PUBLISHED'"];
      const params: unknown[] = [];
      if (filter.code !== undefined) {
        params.push(filter.code);
        conditions.push(`code = $${params.length}`);
      }
      if (filter.state !== undefined) {
        if (filter.state === null) {
          conditions.push('state IS NULL');
        } else {
          params.push(filter.state);
          conditions.push(`state = $${params.length}`);
        }
      }
      const { rows } = await client.query<RulePackRow>(
        `SELECT code, state, local_body, version, effective_from, effective_to, payload, notes
           FROM rule_packs
          WHERE ${conditions.join(' AND ')}
          ORDER BY code, effective_from`,
        params,
      );
      return rows.map(rowToPack);
    });

    const merged = mergeRulePacks(VERIFIED_RULE_PACKS, tenantPacks);
    this.packCache.set(tenantId, { at: Date.now(), packs: merged });
    return applyFilter(merged, filter);
  }

  /**
   * Publish a tenant rule-pack. Maker-checker: the approver must be a different
   * user from the publisher, and only PUBLISHED packs are ever applied.
   */
  async publish(
    tenantId: string,
    publishedBy: string,
    approvedBy: string,
    pack: {
      code: string;
      state?: string | null;
      localBody?: string | null;
      version: string;
      effectiveFrom: string;
      effectiveTo?: string | null;
      payload: unknown;
      notes?: string[];
    },
  ): Promise<void> {
    if (publishedBy === approvedBy) {
      throw new BadRequestException(
        'Maker-checker: the approver must be a different user from the publisher.',
      );
    }
    if (!isUuid(approvedBy)) {
      throw new BadRequestException('approvedBy must be the approver\'s uuid.');
    }
    await this.db.withTenant(tenantId, async (client) => {
      await client.query(
        `INSERT INTO rule_packs
           (tenant_id, code, state, local_body, version, effective_from, effective_to, payload, status, published_by, approved_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'PUBLISHED', $9, $10, $11)`,
        [
          tenantId,
          pack.code,
          pack.state ?? null,
          pack.localBody ?? null,
          pack.version,
          pack.effectiveFrom,
          pack.effectiveTo ?? null,
          JSON.stringify(pack.payload ?? {}),
          publishedBy,
          approvedBy,
          pack.notes ?? [],
        ],
      );
    });
    // A published pack takes effect immediately ? drop the cached copy.
    this.packCache.delete(tenantId);
  }
}

/** Both filters apply together: ?code=PT&state=MH means PT packs for MH only. */
function applyFilter(
  packs: readonly RulePack[],
  filter: { code?: string; state?: string | null },
): RulePack[] {
  return packs.filter(
    (pack) =>
      (filter.code === undefined || pack.code === filter.code) &&
      (filter.state === undefined || pack.state === filter.state),
  );
}
