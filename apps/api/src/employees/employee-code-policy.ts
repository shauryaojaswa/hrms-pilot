/**
 * Per-company automatic employee-code policy.
 *
 * Stored as effective-dated rows in `tenant_settings` under the key
 * `employee_code_policy` (the same close-open-and-insert convention as the
 * payroll policy). Stored `value` jsonb holds the five configuration fields
 * only:
 *   { enabled, pattern, nextSequence, applyToManualCreate, applyToImport }
 *
 * Pattern grammar: exactly one `{SEQ:n}` placeholder (n integer 1..10) and
 * literal characters from `[A-Za-z0-9._/-]` only. Sequence rendering is
 * deterministic zero-padding (`String(seq).padStart(width, '0')`).
 *
 * Allocation (`allocateEmployeeCode`) ALWAYS runs on the caller's transaction
 * client: it locks the effective policy row `FOR UPDATE`, skips codes that
 * already exist in `employees` (left over from manual or imported codes) and
 * writes `nextSequence` back to that exact locked row. The sequence increment
 * and the employee insert therefore commit — or roll back — together.
 */
import { BadRequestException } from '@nestjs/common';
import type pg from 'pg';
import { isDateString } from '../common/validation.js';

export const EMPLOYEE_CODE_POLICY_KEY = 'employee_code_policy';
export const DEFAULT_EMPLOYEE_CODE_PATTERN = 'EMP-{SEQ:4}';
export const MAX_NEXT_SEQUENCE = 999_999_999;
export const MAX_RENDERED_CODE_LENGTH = 40;
export const MAX_ALLOCATION_ATTEMPTS = 10_000;

export interface EmployeeCodePolicyConfig {
  enabled: boolean;
  pattern: string;
  nextSequence: number;
  applyToManualCreate: boolean;
  applyToImport: boolean;
}

/** Stored configuration plus the effective start date of the row it came from. */
export interface EmployeeCodePolicy extends EmployeeCodePolicyConfig {
  validFrom: string | null;
}

/** The HTTP shape shared by GET and PUT /v1/employee-code-policy. */
export interface EmployeeCodePolicyView {
  enabled: boolean;
  pattern: string;
  nextSequence: number;
  applyToManualCreate: boolean;
  applyToImport: boolean;
  validFrom: string | null;
  previewExample: string;
}

export const DEFAULT_EMPLOYEE_CODE_POLICY_CONFIG: EmployeeCodePolicyConfig = {
  enabled: false,
  pattern: DEFAULT_EMPLOYEE_CODE_PATTERN,
  nextSequence: 1,
  applyToManualCreate: true,
  applyToImport: false,
};

const PATTERN_RE = /^([A-Za-z0-9._/-]*)\{SEQ:([1-9]\d?)\}([A-Za-z0-9._/-]*)$/;
const POLICY_FIELDS = new Set([
  'enabled',
  'pattern',
  'nextSequence',
  'applyToManualCreate',
  'applyToImport',
  'validFrom',
]);

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Parse and validate `{SEQ:n}` pattern. Throws BadRequestException (400) on
 * anything else: missing or repeated placeholder, width outside 1..10, or
 * characters outside `[A-Za-z0-9._/-]` in the literal parts.
 */
export function validateCodePattern(pattern: unknown): { prefix: string; width: number; suffix: string } {
  if (typeof pattern !== 'string') {
    throw new BadRequestException('pattern must be a string containing exactly one {SEQ:n} placeholder');
  }
  if (pattern.length === 0) {
    throw new BadRequestException('pattern must not be empty');
  }
  if (pattern.split('{SEQ').length - 1 !== 1) {
    throw new BadRequestException('pattern must contain exactly one {SEQ:n} placeholder');
  }
  const match = PATTERN_RE.exec(pattern);
  if (!match) {
    throw new BadRequestException(
      'pattern must be one {SEQ:n} placeholder surrounded only by letters, digits, ".", "_", "/" or "-"',
    );
  }
  const width = Number(match[2]);
  if (!Number.isInteger(width) || width < 1 || width > 10) {
    throw new BadRequestException('pattern {SEQ:n} width n must be an integer between 1 and 10');
  }
  return { prefix: match[1]!, width, suffix: match[3]! };
}

/** Render `seq` zero-padded to the pattern's width (longer numbers keep their digits). */
export function renderCode(pattern: string, seq: number): string {
  const { prefix, width, suffix } = validateCodePattern(pattern);
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    throw new BadRequestException('sequence must be a non-negative integer');
  }
  return `${prefix}${String(seq).padStart(width, '0')}${suffix}`;
}

function readNextSequence(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_NEXT_SEQUENCE
  ) {
    throw new BadRequestException(`nextSequence must be an integer between 1 and ${MAX_NEXT_SEQUENCE}`);
  }
  return value;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') {
    throw new BadRequestException(`${field} must be a boolean`);
  }
  return value;
}

/** Project stored jsonb onto a complete config, falling back field-by-field to defaults. */
function configFromValue(value: unknown): EmployeeCodePolicyConfig {
  const raw =
    value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const defaults = DEFAULT_EMPLOYEE_CODE_POLICY_CONFIG;
  let pattern = defaults.pattern;
  if (typeof raw.pattern === 'string') {
    try {
      validateCodePattern(raw.pattern);
      pattern = raw.pattern;
    } catch {
      // A stored pattern that no longer parses falls back to the default.
    }
  }
  const nextSequence =
    typeof raw.nextSequence === 'number' &&
    Number.isInteger(raw.nextSequence) &&
    raw.nextSequence >= 1 &&
    raw.nextSequence <= MAX_NEXT_SEQUENCE
      ? raw.nextSequence
      : defaults.nextSequence;
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : defaults.enabled,
    pattern,
    nextSequence,
    applyToManualCreate:
      typeof raw.applyToManualCreate === 'boolean'
        ? raw.applyToManualCreate
        : defaults.applyToManualCreate,
    applyToImport:
      typeof raw.applyToImport === 'boolean' ? raw.applyToImport : defaults.applyToImport,
  };
}

function configOnly(config: EmployeeCodePolicyConfig): EmployeeCodePolicyConfig {
  return {
    enabled: config.enabled,
    pattern: config.pattern,
    nextSequence: config.nextSequence,
    applyToManualCreate: config.applyToManualCreate,
    applyToImport: config.applyToImport,
  };
}

/** Public HTTP view: config + validFrom + previewExample. */
export function toEmployeeCodePolicyView(policy: EmployeeCodePolicy): EmployeeCodePolicyView {
  return {
    ...configOnly(policy),
    validFrom: policy.validFrom,
    previewExample: renderCode(policy.pattern, policy.nextSequence),
  };
}

/**
 * Read the tenant's policy in force today (`client` already in tenant context).
 * Falls back to the newest open row (e.g. a future-dated first save) and then
 * to house defaults with `validFrom: null` when never configured.
 */
export async function readEmployeeCodePolicy(
  client: pg.PoolClient,
  tenantId: string,
): Promise<EmployeeCodePolicy> {
  const today = todayIso();
  const effective = await client.query<{ value: unknown; valid_from: string }>(
    `SELECT value, to_char(valid_from, 'YYYY-MM-DD') AS valid_from
       FROM tenant_settings
      WHERE tenant_id = $1 AND key = $2
        AND valid_from <= $3::date
        AND (valid_to IS NULL OR valid_to >= $3::date)
      ORDER BY valid_from DESC, recorded_at DESC
      LIMIT 1`,
    [tenantId, EMPLOYEE_CODE_POLICY_KEY, today],
  );
  let row = effective.rows[0];
  if (!row) {
    const open = await client.query<{ value: unknown; valid_from: string }>(
      `SELECT value, to_char(valid_from, 'YYYY-MM-DD') AS valid_from
         FROM tenant_settings
        WHERE tenant_id = $1 AND key = $2 AND recorded_until IS NULL
        ORDER BY valid_from DESC, recorded_at DESC
        LIMIT 1`,
      [tenantId, EMPLOYEE_CODE_POLICY_KEY],
    );
    row = open.rows[0];
  }
  if (!row) return { ...DEFAULT_EMPLOYEE_CODE_POLICY_CONFIG, validFrom: null };
  return { ...configFromValue(row.value), validFrom: row.valid_from };
}

/**
 * Merge a PUT body over the current policy and validate every resulting field.
 * Unknown keys are rejected with 400 so a typo never silently no-ops.
 */
export function buildEmployeeCodePolicyPatch(
  current: EmployeeCodePolicy,
  body: unknown,
): { config: EmployeeCodePolicyConfig; validFrom: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new BadRequestException('body must be an object');
  }
  const raw = body as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!POLICY_FIELDS.has(key)) {
      throw new BadRequestException(`unknown field "${key}" for employee code policy`);
    }
  }
  const config: EmployeeCodePolicyConfig = configOnly(current);
  if (raw.enabled !== undefined) config.enabled = readBoolean(raw.enabled, 'enabled');
  if (raw.pattern !== undefined) {
    validateCodePattern(raw.pattern);
    config.pattern = raw.pattern as string;
  }
  if (raw.nextSequence !== undefined) config.nextSequence = readNextSequence(raw.nextSequence);
  if (raw.applyToManualCreate !== undefined) {
    config.applyToManualCreate = readBoolean(raw.applyToManualCreate, 'applyToManualCreate');
  }
  if (raw.applyToImport !== undefined) {
    config.applyToImport = readBoolean(raw.applyToImport, 'applyToImport');
  }
  let validFrom = todayIso();
  if (raw.validFrom !== undefined) {
    if (!isDateString(raw.validFrom)) {
      throw new BadRequestException('validFrom must be a YYYY-MM-DD date');
    }
    validFrom = raw.validFrom;
  }
  const rendered = renderCode(config.pattern, config.nextSequence);
  if (rendered.length > MAX_RENDERED_CODE_LENGTH) {
    throw new BadRequestException(
      `rendered employee code must be at most ${MAX_RENDERED_CODE_LENGTH} characters`,
    );
  }
  return { config, validFrom };
}

/** Write a new effective-dated policy row, closing the previous open one. */
export async function saveEmployeeCodePolicy(
  client: pg.PoolClient,
  tenantId: string,
  config: EmployeeCodePolicyConfig,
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
    [tenantId, EMPLOYEE_CODE_POLICY_KEY, validFrom],
  );
  await client.query(
    `INSERT INTO tenant_settings (tenant_id, key, value, valid_from, valid_to, recorded_at, created_by)
     VALUES ($1, $2, $3::jsonb, $4::date, NULL, clock_timestamp(), $5)`,
    [tenantId, EMPLOYEE_CODE_POLICY_KEY, JSON.stringify(configOnly(config)), validFrom, userId],
  );
}

/**
 * Allocate the next unused code atomically on the caller's client/transaction.
 *
 * Locks the effective policy row `FOR UPDATE`, renders from its stored
 * `nextSequence`, skips codes already present in `employees` for this tenant,
 * and updates `nextSequence` IN PLACE on that exact locked row (targeted by its
 * primary-key columns, never by `now()`).
 */
export async function allocateEmployeeCode(
  client: pg.PoolClient,
  tenantId: string,
): Promise<string> {
  const today = todayIso();
  // Format timestamps in SQL: JS Date truncates timestamptz microseconds, and
  // `recorded_at` is part of the primary key we target in the UPDATE below.
  const locked = await client.query<{
    value: unknown;
    valid_from: string;
    recorded_at: string;
  }>(
    `SELECT value,
            to_char(valid_from, 'YYYY-MM-DD') AS valid_from,
            to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS recorded_at
       FROM tenant_settings
      WHERE tenant_id = $1 AND key = $2
        AND valid_from <= $3::date
        AND (valid_to IS NULL OR valid_to >= $3::date)
      ORDER BY valid_from DESC, recorded_at DESC
      LIMIT 1
      FOR UPDATE`,
    [tenantId, EMPLOYEE_CODE_POLICY_KEY, today],
  );
  const row = locked.rows[0];
  if (!row) {
    throw new BadRequestException('employee code policy is not stored for today');
  }
  const stored = (row.value ?? {}) as Record<string, unknown>;
  const pattern = validateStoredPattern(stored.pattern);
  let seq =
    typeof stored.nextSequence === 'number' && Number.isInteger(stored.nextSequence) && stored.nextSequence >= 1
      ? stored.nextSequence
      : 1;

  for (let attempt = 0; attempt < MAX_ALLOCATION_ATTEMPTS; attempt += 1, seq += 1) {
    const candidate = renderCode(pattern, seq);
    if (candidate.length > MAX_RENDERED_CODE_LENGTH) {
      throw new BadRequestException(
        `allocated employee code would exceed ${MAX_RENDERED_CODE_LENGTH} characters`,
      );
    }
    const used = await client.query(
      'SELECT 1 FROM employees WHERE tenant_id = $1 AND employee_code = $2 LIMIT 1',
      [tenantId, candidate],
    );
    if (used.rows.length > 0) continue;

    const updated = await client.query(
      `UPDATE tenant_settings
          SET value = jsonb_set(value, '{nextSequence}', to_jsonb($5::int), true)
        WHERE tenant_id = $1 AND key = $2 AND valid_from = $3::date AND recorded_at = $4::timestamptz`,
      [tenantId, EMPLOYEE_CODE_POLICY_KEY, row.valid_from, row.recorded_at, seq + 1],
    );
    if (updated.rowCount !== 1) {
      throw new Error('employee code policy sequence update matched no locked row');
    }
    return candidate;
  }
  throw new BadRequestException(
    `could not find an unused employee code after ${MAX_ALLOCATION_ATTEMPTS} attempts`,
  );
}

function validateStoredPattern(pattern: unknown): string {
  validateCodePattern(pattern);
  return pattern as string;
}
