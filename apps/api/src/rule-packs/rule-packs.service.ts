/**
 * Rule-packs: platform law (compiled into the engine) + tenant overrides (the
 * database).
 *
 * A tenant pack overrides platform packs with the same key (code + state +
 * local body) ONLY inside its own effective date interval — see
 * `mergeRulePacks` in @hrms/payroll-runner, the single canonical
 * implementation shared with the worker.
 */
import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import {
  VERIFIED_RULE_PACKS,
  validateRulePack,
  type RulePack,
} from '@hrms/payroll-engine';
import {
  mergeRulePacks,
  normalizePayload,
  packKey,
  rowToPack,
  type TenantPackRow,
} from '@hrms/payroll-runner';
import { DatabaseService } from '../db/database.service.js';

// Single canonical implementations live in @hrms/payroll-runner; re-exported
// here for existing callers/tests that imported them from this module.
export { mergeRulePacks, normalizePayload, packKey, rowToPack };
export type { TenantPackRow };

@Injectable()
export class RulePacksService {
  /**
   * Effective packs per tenant, cached for a few seconds.
   *
   * The cached value is ALWAYS the tenant's complete unfiltered merged pack
   * list. Request filters are applied only after the cache read: caching a
   * filtered subset under the tenant key let a browser opening
   * `/v1/rule-packs?code=PF` replace the tenant's complete law with only PF
   * packs for five seconds, silently dropping approved tenant overrides from
   * a payroll run in the same process.
   *
   * Bounded to 512 tenant entries (insertion-order LRU) so an unbounded set
   * of tenant ids cannot grow this process's memory.
   */
  private readonly packCache = new Map<string, { at: number; packs: RulePack[] }>();
  private static readonly CACHE_MS = 5_000;
  private static readonly MAX_CACHE_ENTRIES = 512;

  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /** Drop a tenant's cached effective packs (call after any status change). */
  invalidate(tenantId: string): void {
    this.packCache.delete(tenantId);
  }

  /** Every pack that could apply to this tenant, platform + tenant overrides. */
  async effective(
    tenantId: string,
    filter: { code?: string; state?: string | null } = {},
  ): Promise<RulePack[]> {
    const cached = this.readCache(tenantId);
    if (cached) {
      return applyFilter(cached, filter);
    }
    const tenantPacks = await this.db.withTenant(tenantId, async (client) => {
      // UNFILTERED on purpose: only status and tenant scope belong in the
      // cached read. code/state filters are applied after the cache read.
      const { rows } = await client.query<TenantPackRow>(
        `SELECT code, state, local_body, version, effective_from, effective_to, payload, notes
           FROM rule_packs
          WHERE status = 'PUBLISHED'
            AND tenant_id = app_current_tenant()
          ORDER BY code, effective_from`,
      );
      return rows.map(rowToPack);
    });

    const merged = mergeRulePacks(VERIFIED_RULE_PACKS, tenantPacks);
    this.writeCache(tenantId, merged);
    return applyFilter(merged, filter);
  }

  private readCache(tenantId: string): RulePack[] | null {
    const cached = this.packCache.get(tenantId);
    if (!cached) return null;
    if (Date.now() - cached.at >= RulePacksService.CACHE_MS) {
      this.packCache.delete(tenantId);
      return null;
    }
    // Refresh insertion order: a frequently used tenant stays in the cache.
    this.packCache.delete(tenantId);
    this.packCache.set(tenantId, cached);
    return cached.packs;
  }

  private writeCache(tenantId: string, packs: RulePack[]): void {
    this.packCache.delete(tenantId);
    while (this.packCache.size >= RulePacksService.MAX_CACHE_ENTRIES) {
      const oldest = this.packCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.packCache.delete(oldest);
    }
    this.packCache.set(tenantId, { at: Date.now(), packs });
  }

  /**
   * Propose a tenant rule-pack (maker).
   *
   * The pack is written as DRAFT and a maker-checker request is opened. Nothing
   * is applied until a DIFFERENT authenticated user approves it — the approver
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
    // A published pack takes effect immediately — drop the cached copy.
    this.invalidate(tenantId);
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
