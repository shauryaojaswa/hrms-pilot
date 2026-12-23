/**
 * The salary component catalogue, checked before it is stored.
 *
 * Two questions are answered here, and both are answered at SAVE time:
 *
 *   1. is this a component the payroll engine can understand? It is built as
 *      a `ComponentDef` and handed to the engine's own validator - the same
 *      one a salary version uses - so the catalogue and the version cannot
 *      drift apart.
 *   2. is the catalogue still a DAG? A formula may only reference a component
 *      that exists, and no component may (transitively) reference itself.
 *      `orderComponents` already answers both, with the cycle path spelled
 *      out; this module turns its refusal into a 400 instead of a 500.
 *
 * Everything here is pure: no database, no request. The unit test pins it
 * without Postgres.
 */
import { BadRequestException } from '@nestjs/common';
import {
  StructureError,
  orderComponents,
  type ComponentDef,
  type ExemptionKind,
  type RoundingPolicy,
  type WageCharacter,
} from '@hrms/payroll-engine';
import { ValidationError } from '../common/validation.js';
import { validateComponentDef } from '../employees/employees.validation.js';

/** The shape of a component code: upper-case, at most 32 characters. */
export const COMPONENT_CODE = /^[A-Z][A-Z0-9_]{0,31}$/;

export const COMPONENT_KINDS = ['EARNING', 'DEDUCTION', 'EMPLOYER'] as const;
export const COMPONENT_SOURCES = ['FIXED', 'FORMULA'] as const;
export const COMPONENT_ROUNDINGS: readonly RoundingPolicy[] = [
  'PAISE_HALF_UP',
  'PAISE_HALF_EVEN',
  'RUPEE_HALF_UP',
  'RUPEE_CEIL',
  'RUPEE_FLOOR',
];

export type SalaryComponentKind = (typeof COMPONENT_KINDS)[number];
export type SalaryComponentSource = (typeof COMPONENT_SOURCES)[number];

/** A catalogue entry, normalised: the API's own shape of a component. */
export interface SalaryComponentInput {
  code: string;
  label: string;
  kind: SalaryComponentKind;
  source: SalaryComponentSource;
  formula: string | null;
  rounding: RoundingPolicy;
  prorate: boolean;
  balancing: boolean;
  character: WageCharacter;
  exemptUnder: ExemptionKind;
  exportColumn: string | null;
  sortOrder: number;
}

function fail(message: string): never {
  throw new ValidationError(message);
}

/** The code, upper-cased and pattern-checked. A code is a stable key. */
export function normalizeComponentCode(value: unknown): string {
  const code = String(value ?? '').trim().toUpperCase();
  if (!COMPONENT_CODE.test(code)) {
    throw new ValidationError(
      'code must start with a letter and hold upper-case letters, digits or underscores (up to 32)',
    );
  }
  return code;
}

function readText(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    fail(`${field} is required`);
  }
  return value.trim();
}

function readEnum<T extends string>(value: unknown, allowed: readonly string[], field: string): T {
  const text = String(value ?? '').trim().toUpperCase();
  if (!allowed.includes(text)) {
    fail(`${field} must be one of ${allowed.join(', ')}`);
  }
  return text as T;
}

function readBoolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') fail(`${field} must be boolean`);
  return value;
}

function readExportColumn(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') fail('exportColumn must be a string');
  const text = value.trim();
  if (text.length === 0) return null;
  if (text.length > 80) fail('exportColumn must be 80 characters or fewer');
  return text;
}

function readSortOrder(value: unknown): number {
  if (typeof value === 'string' && value.trim().length === 0) fail('sortOrder must be a whole number');
  const order = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(order)) fail('sortOrder must be a whole number');
  return order;
}

/** The ComponentDef the engine sees for one catalogue entry. */
export function toComponentDef(input: SalaryComponentInput): ComponentDef {
  return {
    code: input.code,
    name: input.label,
    kind: input.kind,
    source: input.source,
    ...(input.formula !== null ? { formula: input.formula } : {}),
    rounding: input.rounding,
    prorate: input.prorate,
    balancing: input.balancing,
    character: input.character,
    exemptUnder: input.exemptUnder,
  };
}

/**
 * A component body, normalised.
 *
 * `partial` is the PATCH case: a field that is absent keeps the value of
 * `current`, and `code` may not change - a version is a new ROW of the same
 * code, never a rename of the old one.
 *
 * The result is validated as a `ComponentDef` by the engine-facing validator,
 * so a character or a rounding the payroll engine does not know is refused
 * here, once, for both the catalogue and the salary version.
 */
export function validateSalaryComponentInput(
  body: unknown,
  options: { partial?: boolean; currentCode?: string; current?: SalaryComponentInput | null } = {},
): SalaryComponentInput {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('body must be an object');
  }
  const raw = body as Record<string, unknown>;
  const partial = options.partial === true;
  const base = partial && options.current ? options.current : null;
  const has = (key: string): boolean => raw[key] !== undefined && raw[key] !== null;

  let code: string;
  if (has('code')) {
    const next = normalizeComponentCode(raw.code);
    if (partial) {
      const current = options.currentCode ?? options.current?.code;
      if (current === undefined || next !== current) {
        throw new ValidationError('code cannot be changed: PATCH creates a new version of the same code');
      }
      code = current;
    } else {
      code = next;
    }
  } else {
    code = options.currentCode ?? options.current?.code ?? fail('code is required');
  }

  const label = has('label') ? readText(raw.label, 'label') : base?.label ?? fail('label is required');
  const kind = has('kind')
    ? readEnum<SalaryComponentKind>(raw.kind, COMPONENT_KINDS, 'kind')
    : base?.kind ?? fail('kind is required');
  const source = has('source')
    ? readEnum<SalaryComponentSource>(raw.source, COMPONENT_SOURCES, 'source')
    : base?.source ?? fail('source is required');

  // A FIXED component carries no formula: the amount comes from the salary
  // version. A FORMULA component must carry one, and the validator below
  // refuses an empty one.
  let formula: string | null = null;
  if (source === 'FORMULA') {
    const value = has('formula') ? raw.formula : base?.formula ?? null;
    formula = value === null ? null : String(value).trim();
  }

  const rounding = has('rounding')
    ? readEnum<RoundingPolicy>(raw.rounding, COMPONENT_ROUNDINGS, 'rounding')
    : base?.rounding ?? fail('rounding is required');
  const prorate = has('prorate') ? readBoolean(raw.prorate, 'prorate') : base?.prorate ?? true;
  const balancing = has('balancing') ? readBoolean(raw.balancing, 'balancing') : base?.balancing ?? false;
  const character = has('character')
    ? String(raw.character).trim().toUpperCase()
    : base?.character ?? fail('character is required');
  const exemptUnder = has('exemptUnder')
    ? String(raw.exemptUnder).trim().toUpperCase()
    : base?.exemptUnder ?? 'NONE';
  const exportColumn = has('exportColumn') ? readExportColumn(raw.exportColumn) : base?.exportColumn ?? null;
  const sortOrder = has('sortOrder') ? readSortOrder(raw.sortOrder) : base?.sortOrder ?? 0;

  // The engine's own validator: the catalogue accepts exactly what a salary
  // version accepts. Its field for the label is `name`.
  validateComponentDef({
    code,
    name: label,
    kind,
    source,
    ...(formula !== null ? { formula } : {}),
    rounding,
    prorate,
    balancing,
    character,
    exemptUnder,
  });

  return {
    code,
    label,
    kind,
    source,
    formula,
    rounding,
    prorate,
    balancing,
    character: character as WageCharacter,
    exemptUnder: exemptUnder as ExemptionKind,
    exportColumn,
    sortOrder,
  };
}

/**
 * The whole catalogue must stay a DAG.
 *
 * The candidate REPLACES its own code in the existing set (a PATCH is the new
 * version of the same component, not a second component beside the old one),
 * and the resulting structure is ordered by the engine. A cycle - including
 * the one-component cycle A -> A - or a reference to a code that does not
 * exist is refused HERE, as a 400, before anything is written.
 */
export function assertValidComponentDag(
  existingActiveComponents: readonly ComponentDef[],
  candidate: ComponentDef,
): void {
  const byCode = new Map<string, ComponentDef>();
  for (const component of existingActiveComponents) byCode.set(component.code, component);
  byCode.set(candidate.code, candidate);
  try {
    orderComponents([...byCode.values()]);
  } catch (error) {
    if (error instanceof StructureError) throw new BadRequestException(error.message);
    throw error;
  }
}
