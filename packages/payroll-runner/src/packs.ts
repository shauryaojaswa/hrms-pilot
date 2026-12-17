/**
 * Resolving which law applies.
 *
 * Platform law is compiled into the engine (VERIFIED_RULE_PACKS). A tenant may
 * publish its own pack, and a tenant pack REPLACES the platform pack with the
 * same code + state + local body — it never competes with it, because "which
 * pack wins" must never depend on version-string ordering.
 *
 * The caller owns the transaction and the tenant context.
 */
import { VERIFIED_RULE_PACKS, type RulePack, type RulePackCode } from '@hrms/payroll-engine';
import type pg from 'pg';

export function packKey(pack: {
  code: string;
  state: string | null;
  localBody: string | null;
}): string {
  return `${pack.code}|${pack.state ?? ''}|${pack.localBody ?? ''}`;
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

/** Tenant packs replace the platform packs with the same key. */
export function mergeRulePacks(
  platform: readonly RulePack[],
  tenant: readonly RulePack[],
): RulePack[] {
  if (tenant.length === 0) return [...platform];
  const overridden = new Set(tenant.map(packKey));
  return [...platform.filter((pack) => !overridden.has(packKey(pack))), ...tenant];
}

export interface TenantPackRow {
  code: string;
  state: string | null;
  local_body: string | null;
  version: string;
  effective_from: string;
  effective_to: string | null;
  payload: unknown;
  notes: string[] | null;
}

export function rowToPack(row: TenantPackRow): RulePack {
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

/** Every pack that could apply to this tenant: platform law + tenant overrides. */
export async function loadEffectivePacks(client: pg.PoolClient): Promise<RulePack[]> {
  const { rows } = await client.query<TenantPackRow>(
    `SELECT code, state, local_body, version, effective_from, effective_to, payload, notes
       FROM rule_packs
      WHERE status = 'PUBLISHED'
      ORDER BY code, effective_from`,
  );
  return mergeRulePacks(VERIFIED_RULE_PACKS, rows.map(rowToPack));
}
