/**
 * Resolving which law applies.
 *
 * Platform law is compiled into the engine (VERIFIED_RULE_PACKS). A tenant may
 * publish its own pack, and a tenant pack overrides the platform pack with the
 * same code + state + local body ONLY inside the tenant pack's effective date
 * interval — outside that interval the platform pack still applies. Replacing
 * the platform pack for all dates made March 2026 payroll throw once a tenant
 * published an override effective April 2026.
 *
 * The caller owns the transaction and the tenant context.
 */
import {
  RulePackError,
  VERIFIED_RULE_PACKS,
  validateRulePack,
  type RulePack,
  type RulePackCode,
} from '@hrms/payroll-engine';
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
 * compiled into the engine. Non-money fields are left untouched.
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

/**
 * Convert a rule_packs row into an engine pack and validate it on load.
 *
 * Structural validation normally runs at propose/publish, but a corrupt or
 * hand-edited stored row must fail closed HERE, naming the pack, rather than
 * surfacing later as `undefined` inside payroll arithmetic.
 */
export function rowToPack(row: TenantPackRow): RulePack {
  const pack = {
    code: row.code as RulePackCode,
    version: row.version,
    effectiveFrom: row.effective_from,
    effectiveTo: row.effective_to,
    state: row.state,
    localBody: row.local_body,
    notes: row.notes ?? [],
    payload: normalizePayload(row.payload),
  } as RulePack;
  const problems = validateRulePack(pack);
  if (problems.length > 0) {
    throw new RulePackError(
      `rule-pack ${row.code} version ${row.version} failed validation on load: ${problems.join('; ')}`,
    );
  }
  return pack;
}

/** Next calendar day for a YYYY-MM-DD date (UTC arithmetic, no local timezone). */
function nextDay(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const next = new Date(Date.UTC(year!, month! - 1, day! + 1));
  return next.toISOString().slice(0, 10);
}

/** Previous calendar day for a YYYY-MM-DD date. */
function previousDay(date: string): string {
  const [year, month, day] = date.split('-').map(Number);
  const prev = new Date(Date.UTC(year!, month! - 1, day! - 1));
  return prev.toISOString().slice(0, 10);
}

interface Interval {
  from: string;
  to: string | null;
}

/**
 * Subtract one or more inclusive date intervals from [from, to] (null = open).
 * Returns the remaining non-overlapping inclusive sub-intervals, in date order.
 */
function subtractIntervals(
  from: string,
  to: string | null,
  cuts: readonly Interval[],
): Interval[] {
  const relevant = cuts
    .filter(
      (cut) =>
        (to === null || cut.from <= to) &&
        (cut.to === null || cut.to >= from),
    )
    .sort((a, b) => compareText(a.from, b.from));
  const remaining: Interval[] = [];
  let cursor: string | null = from;
  for (const cut of relevant) {
    if (cursor === null) break;
    if (to !== null && cursor > to) break;
    if (cut.to !== null && cut.to < cursor) continue;
    if (cut.from > cursor) {
      // cut.from is inside [cursor, to] (or to is open), so there is a gap
      // before the cut that the platform pack still governs.
      remaining.push({ from: cursor, to: previousDay(cut.from) });
    }
    if (cut.to === null) {
      cursor = null;
      break;
    }
    const after = nextDay(cut.to);
    if (after > cursor) cursor = after;
    if (to !== null && cursor > to) cursor = null;
  }
  if (cursor !== null && (to === null || cursor <= to)) {
    remaining.push({ from: cursor, to });
  }
  return remaining;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic pack order: code, state, localBody, effectiveFrom, version. */
function comparePacks(a: RulePack, b: RulePack): number {
  return (
    compareText(a.code, b.code) ||
    compareText(a.state ?? '', b.state ?? '') ||
    compareText(a.localBody ?? '', b.localBody ?? '') ||
    compareText(a.effectiveFrom, b.effectiveFrom) ||
    compareText(a.version, b.version)
  );
}

/**
 * Merge platform law with tenant overrides using interval subtraction.
 *
 * A tenant pack with key code|state|localBody overrides platform packs with
 * that key only within the tenant pack's effective interval [effectiveFrom,
 * effectiveTo] (null effectiveTo = open-ended). Each platform pack's interval
 * is split into the remaining sub-intervals, keeping the platform pack's
 * version and payload unchanged. Output is sorted deterministically.
 */
export function mergeRulePacks(
  platform: readonly RulePack[],
  tenant: readonly RulePack[],
): RulePack[] {
  const cutsByKey = new Map<string, Interval[]>();
  for (const pack of tenant) {
    const key = packKey(pack);
    const cuts = cutsByKey.get(key);
    if (cuts) cuts.push({ from: pack.effectiveFrom, to: pack.effectiveTo });
    else cutsByKey.set(key, [{ from: pack.effectiveFrom, to: pack.effectiveTo }]);
  }

  const merged: RulePack[] = [];
  for (const pack of platform) {
    const cuts = cutsByKey.get(packKey(pack));
    if (!cuts || cuts.length === 0) {
      merged.push(pack);
      continue;
    }
    const remaining = subtractIntervals(pack.effectiveFrom, pack.effectiveTo, cuts);
    for (const interval of remaining) {
      merged.push({ ...pack, effectiveFrom: interval.from, effectiveTo: interval.to });
    }
  }
  merged.push(...tenant);
  merged.sort(comparePacks);
  return merged;
}

/**
 * Every pack that could apply to this tenant: platform law + tenant overrides.
 *
 * Only the CURRENT tenant's own published rows are loaded — platform rows in
 * the table (tenant_id IS NULL) are never treated as tenant overrides because
 * platform law comes from the compiled VERIFIED_RULE_PACKS. RLS enforces the
 * tenant boundary as a second line of defence.
 */
export async function loadEffectivePacks(
  client: pg.PoolClient,
  platformPacks: readonly RulePack[] = VERIFIED_RULE_PACKS,
): Promise<RulePack[]> {
  const { rows } = await client.query<TenantPackRow>(
    `SELECT code, state, local_body, version, effective_from, effective_to, payload, notes
       FROM rule_packs
      WHERE status = 'PUBLISHED'
        AND tenant_id IS NOT NULL
        AND tenant_id = app_current_tenant()
      ORDER BY code, effective_from`,
  );
  return mergeRulePacks(platformPacks, rows.map(rowToPack));
}
