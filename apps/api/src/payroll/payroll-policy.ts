/**
 * THE COMPANY'S PAYROLL POLICY, as effective-dated tenant settings.
 *
 * A company can set its own LOP model and divisor, overtime divisor and
 * multiplier, gratuity and bonus provision rates, wage-floor switch, ESI
 * component base and rounding reconciliation mode in `tenant_settings`
 * (`key = 'payroll_policy'`), effective from a date. A change to the policy
 * is a new row from a new date; history is closed, never edited in place.
 *
 * Both the API (preview and run) and the worker honour it: the API resolves
 * the policy ONCE for a request - house defaults, then the company's stored
 * policy for the period's start date, then any explicit request override -
 * and that resolved object is what goes into the run manifest and the job
 * payload the worker receives.
 */
import { BadRequestException } from '@nestjs/common';
import type pg from 'pg';
import { Decimal } from '@hrms/money';
import { isDateString } from '../common/validation.js';
import type { PayrollPolicy } from '@hrms/payroll-engine';

export const PAYROLL_POLICY_SETTING_KEY = 'payroll_policy';

const KNOWN_KEYS = new Set([
  'lopModel',
  'lopDivisor',
  'otDivisorDays',
  'otHoursPerDay',
  'otMultiplier',
  'wageFloorEnabled',
  'gratuityProvisionRate',
  'bonusProvisionRate',
  'minimumNetPaise',
  'esiWageComponents',
  'roundingReconciliation',
  'requireLockedAttendance',
  'periodCredit',
  'esiAutoApplicability',
  'esiApplicabilityComponents',
  'esiLimitCrossingAction',
  'incentiveGrossUpRate',
  'incentiveGrossUpCodes',
]);

/** A payroll component code, as the salary structures carry them. */
const COMPONENT_CODE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;

function componentCodeList(value: unknown, field: string): string[] | null {
  if (value === null) return null;
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === 'string' && COMPONENT_CODE.test(item))
  ) {
    throw new BadRequestException(`${field} must be a list of component codes, or null`);
  }
  return value.length > 0 ? (value as string[]) : null;
}

/**
 * Validate and normalise a partial payroll policy. Every unknown key is a
 * 400 - a typo in a policy must fail loudly, never be ignored and paid at
 * the house default.
 */
export function readPolicyPatch(input: unknown): Partial<PayrollPolicy> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new BadRequestException('policy must be an object');
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!KNOWN_KEYS.has(key)) {
      throw new BadRequestException(`unknown payroll policy key "${key}"`);
    }
  }
  const out: Record<string, unknown> = {};
  if (raw.lopModel !== undefined) {
    if (raw.lopModel !== 'FIXED_DIVISOR' && raw.lopModel !== 'CALENDAR_DAYS') {
      throw new BadRequestException('lopModel must be FIXED_DIVISOR or CALENDAR_DAYS');
    }
    out.lopModel = raw.lopModel;
  }
  for (const field of ['lopDivisor'] as const) {
    if (raw[field] !== undefined) {
      const n = Number(raw[field]);
      if (!Number.isInteger(n) || n < 1 || n > 31) {
        throw new BadRequestException(`${field} must be a whole number between 1 and 31`);
      }
      out[field] = n;
    }
  }
  for (const field of ['otDivisorDays', 'otHoursPerDay'] as const) {
    if (raw[field] !== undefined) {
      const n = Number(raw[field]);
      if (!Number.isFinite(n) || n <= 0 || n > 365) {
        throw new BadRequestException(`${field} must be a positive number`);
      }
      out[field] = n;
    }
  }
  for (const field of ['otMultiplier', 'gratuityProvisionRate', 'bonusProvisionRate'] as const) {
    if (raw[field] !== undefined) {
      const s = String(raw[field]);
      if (!/^\d+(\.\d+)?$/.test(s)) throw new BadRequestException(`${field} must be a decimal string`);
      out[field] = s;
    }
  }
  for (const flag of ['wageFloorEnabled', 'requireLockedAttendance', 'periodCredit', 'esiAutoApplicability'] as const) {
    if (raw[flag] !== undefined) {
      if (typeof raw[flag] !== 'boolean') {
        throw new BadRequestException(`${flag} must be a boolean`);
      }
      out[flag] = raw[flag];
    }
  }
  if (raw.esiLimitCrossingAction !== undefined) {
    if (raw.esiLimitCrossingAction !== 'WARN' && raw.esiLimitCrossingAction !== 'BLOCK') {
      throw new BadRequestException('esiLimitCrossingAction must be WARN or BLOCK');
    }
    out.esiLimitCrossingAction = raw.esiLimitCrossingAction;
  }
  if (raw.esiApplicabilityComponents !== undefined) {
    out.esiApplicabilityComponents = componentCodeList(
      raw.esiApplicabilityComponents,
      'esiApplicabilityComponents',
    );
  }
  if (raw.incentiveGrossUpCodes !== undefined) {
    out.incentiveGrossUpCodes = componentCodeList(raw.incentiveGrossUpCodes, 'incentiveGrossUpCodes');
  }
  if (raw.incentiveGrossUpRate !== undefined) {
    const value = raw.incentiveGrossUpRate;
    const text = typeof value === 'string' ? value : String(value);
    if (value === null || !/^\d+(\.\d+)?$/.test(text)) {
      throw new BadRequestException('incentiveGrossUpRate must be a decimal string between 0 and 1');
    }
    // Exact decimal comparison - never a float.
    let rate: Decimal;
    try {
      rate = new Decimal(text);
    } catch {
      throw new BadRequestException('incentiveGrossUpRate must be a decimal string between 0 and 1');
    }
    if (rate.lt(0) || rate.gt(1)) {
      throw new BadRequestException('incentiveGrossUpRate must be a decimal string between 0 and 1');
    }
    out.incentiveGrossUpRate = text;
  }
  if (raw.minimumNetPaise !== undefined) {
    if (raw.minimumNetPaise === null) out.minimumNetPaise = null;
    else if (typeof raw.minimumNetPaise === 'string' && /^\d+$/.test(raw.minimumNetPaise)) {
      out.minimumNetPaise = raw.minimumNetPaise;
    } else if (typeof raw.minimumNetPaise === 'bigint' && raw.minimumNetPaise >= 0n) {
      out.minimumNetPaise = raw.minimumNetPaise.toString();
    } else {
      throw new BadRequestException('minimumNetPaise must be a non-negative integer paise string or null');
    }
  }
  if (raw.esiWageComponents !== undefined) {
    if (raw.esiWageComponents === null) out.esiWageComponents = null;
    else if (
      Array.isArray(raw.esiWageComponents) &&
      raw.esiWageComponents.every((item) => typeof item === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,31}$/.test(item))
    ) {
      out.esiWageComponents = raw.esiWageComponents.length > 0 ? raw.esiWageComponents : null;
    } else {
      throw new BadRequestException('esiWageComponents must be a list of component codes, or null');
    }
  }
  if (raw.roundingReconciliation !== undefined) {
    if (raw.roundingReconciliation !== 'BALANCE' && raw.roundingReconciliation !== 'COMPONENT_SUM') {
      throw new BadRequestException('roundingReconciliation must be BALANCE or COMPONENT_SUM');
    }
    out.roundingReconciliation = raw.roundingReconciliation;
  }
  return out as Partial<PayrollPolicy>;
}

/** The tenant's policy in force for a date (a client already in tenant context). */
export async function loadTenantPolicyForDate(
  client: pg.PoolClient,
  tenantId: string,
  onDate: string,
): Promise<Partial<PayrollPolicy>> {
  const rows = await client.query<{ value: unknown }>(
    `SELECT value FROM tenant_settings
      WHERE tenant_id = $1 AND key = $2
        AND valid_from <= $3::date
        AND (valid_to IS NULL OR valid_to >= $3::date)
      ORDER BY valid_from DESC, recorded_at DESC
      LIMIT 1`,
    [tenantId, PAYROLL_POLICY_SETTING_KEY, onDate],
  );
  if (rows.rows.length === 0) return {};
  return readPolicyPatch(rows.rows[0]!.value);
}

/** Serialisable view of a policy (bigint minimumNetPaise as a string). */
export function policyForStorage(policy: Partial<PayrollPolicy>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...policy };
  if (out.minimumNetPaise !== undefined && out.minimumNetPaise !== null) {
    out.minimumNetPaise = String(out.minimumNetPaise);
  }
  return out;
}

/** Write a new effective-dated policy row, closing the open one. */
export async function saveTenantPolicy(
  client: pg.PoolClient,
  tenantId: string,
  policy: Partial<PayrollPolicy>,
  validFrom: string,
  userId: string,
): Promise<void> {
  if (!isDateString(validFrom)) {
    throw new BadRequestException('validFrom must be a YYYY-MM-DD date');
  }
  await client.query(
    `UPDATE tenant_settings
        SET recorded_until = now(),
            valid_to = CASE WHEN valid_from < $3::date THEN ($3::date - 1) ELSE valid_from END
      WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL`,
    [tenantId, PAYROLL_POLICY_SETTING_KEY, validFrom],
  );
  await client.query(
    `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, valid_to, recorded_at, created_by)
     VALUES ($1, $2, $3::jsonb, $4::date, NULL, clock_timestamp(), $5)`,
    [tenantId, PAYROLL_POLICY_SETTING_KEY, JSON.stringify(policyForStorage(policy)), validFrom, userId],
  );
}
