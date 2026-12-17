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
  validateRulePack,
  type RulePack,
  type RulePackCode,
} from '@hrms/payroll-engine';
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
   * Propose a tenant rule-pack (maker).
   *
   * The pack is written as DRAFT and a maker-checker request is opened. Nothing
   * is applied until a DIFFERENT authenticated user approves it ? the approver
   * is never a value the caller supplies in the body.
   */
  async propose(
    tenantId: string,
    requestedBy: string,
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
  ): Promise<{ requestId: string; packId: string }> {
    // Structural validation BEFORE anything is stored: a malformed pack must
    // never reach the approver, let alone a payroll run. The payload arrives as
    // JSON (paise as strings), so it is normalised to the engine's shape first.
    const candidate = {
      code: pack.code,
      version: pack.version,
      effectiveFrom: pack.effectiveFrom,
      effectiveTo: pack.effectiveTo ?? null,
      state: pack.state ?? null,
      localBody: pack.localBody ?? null,
      notes: pack.notes ?? [],
      payload: normalizePayload(pack.payload),
    } as unknown as RulePack;
    console.error('DEBUG-PAYLOAD', JSON.stringify(pack.payload).slice(0, 300));
    const problems = validateRulePack(candidate);
    if (problems.length > 0) {
      throw new BadRequestException(`rule-pack is not valid: ${problems.join('; ')}`);
    }

    return this.db.withTenant(tenantId, async (client) => {
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO rule_packs
           (tenant_id, code, state, local_body, version, effective_from, effective_to,
            payload, status, published_by, notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'DRAFT', $9, $10)
         RETURNING id`,
        [
          tenantId,
          pack.code,
          pack.state ?? null,
          pack.localBody ?? null,
          pack.version,
          pack.effectiveFrom,
          pack.effectiveTo ?? null,
          JSON.stringify(pack.payload ?? {}),
          requestedBy,
          pack.notes ?? [],
        ],
      );
      const packId = inserted.rows[0]!.id;
      const request = await client.query<{ id: string }>(
        `INSERT INTO maker_checker_requests
           (tenant_id, action, payload, requested_by, status)
         VALUES ($1, 'rule_pack.publish', $2::jsonb, $3, 'PENDING')
         RETURNING id`,
        [tenantId, JSON.stringify({ packId, code: pack.code, version: pack.version }), requestedBy],
      );
      return { requestId: request.rows[0]!.id, packId };
    });
  }

  /**
   * Approve a proposed pack (checker). The approver comes from the verified
   * session, never from the request body, and must differ from the maker.
   */
  async approve(tenantId: string, requestId: string, approverId: string): Promise<void> {
    await this.db.withTenant(tenantId, async (client) => {
      const request = await client.query<{ id: string; requested_by: string; status: string; payload: { packId?: string } }>(
        `SELECT id, requested_by, status, payload
           FROM maker_checker_requests
          WHERE tenant_id = $1 AND id = $2 AND action = 'rule_pack.publish'`,
        [tenantId, requestId],
      );
      const row = request.rows[0];
      if (!row) throw new BadRequestException('approval request not found');
      if (row.status !== 'PENDING') {
        throw new BadRequestException(`request is already ${row.status}`);
      }
      if (row.requested_by === approverId) {
        throw new BadRequestException(
          'Maker-checker: the approver must be a different user from the proposer.',
        );
      }
      const packId = row.payload?.packId;
      if (!packId) throw new BadRequestException('request does not reference a rule-pack');

      await client.query(
        `UPDATE rule_packs SET status = 'PUBLISHED', approved_by = $3
          WHERE tenant_id = $1 AND id = $2 AND status = 'DRAFT'`,
        [tenantId, packId, approverId],
      );
      await client.query(
        `UPDATE maker_checker_requests
            SET status = 'APPROVED', approved_by = $3, decided_at = now()
          WHERE tenant_id = $1 AND id = $2`,
        [tenantId, requestId, approverId],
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
