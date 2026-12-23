/**
 * THE COMPANY'S OWN EMPLOYEE FIELDS.
 *
 * WHY THIS EXISTS
 *
 * A company must be able to say what an employee carries: a vehicle number, a
 * shift pattern, a blood group, a project code - the fields an Indian HR
 * team actually keeps. Until now the only place for them was
 * `employees.personal`, an untyped jsonb bag with no name, no type, no
 * option list and no way to say a field is required. A company that wanted a
 * vehicle number as a first-class field had to invent a convention and keep
 * it in its head.
 *
 * `employee_field_definitions` is TENANT DATA: the rows say which fields
 * this company has, what they hold, and whether the employee may be saved
 * without them. The company that wrote them owns them, and row-level
 * security - not a WHERE clause - keeps them inside the tenant.
 *
 * THE SYSTEM SET
 *
 * Every company starts with the same sixteen fields, and they are the fields
 * the product reads by name: the ones on the payslip, on the statutory forms
 * and in the employee's own record. A system field may be re-labelled, made
 * required, reordered or hidden - but its key, its type and its section are
 * fixed, because the code reads it by name. A company may also retire a
 * field, but it may never delete one: the values under a retired field are
 * the company's record of its own people.
 *
 * THE SEED IS ONE LIST, IN TWO PLACES
 *
 * The migration (0077) seeds the tenants that existed when it ran; this
 * module seeds a tenant created afterwards. Both produce the SAME rows from
 * the SAME list - `SYSTEM_FIELD_DEFINITIONS` below is that list, and the
 * migration's seed block is its SQL twin.
 */
import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type pg from 'pg';
import { DatabaseService } from '../db/database.service.js';
import { writeAuditLog } from '../audit/audit-log.js';
import { ValidationError } from '../common/validation.js';
import { isValidEmail, validateAddress } from '../employees/employees.validation.js';
import type { TenantContext } from '../tenancy/tenant-context.js';

/** The sections a field may live in. */
export const FIELD_SECTIONS = [
  'PERSONAL',
  'ADDRESS',
  'IDENTITY',
  'BANK',
  'EMPLOYMENT',
  'DOCUMENTS',
  'SALARY',
  'CUSTOM',
] as const;

/** The types a field may hold. */
export const FIELD_DATA_TYPES = [
  'TEXT',
  'NUMBER',
  'MONEY',
  'DATE',
  'SELECT',
  'MULTISELECT',
  'BOOLEAN',
  'PHONE',
  'EMAIL',
  'ADDRESS',
] as const;

/** The key a field is stored under: lower-case, and stable for ever. */
const FIELD_KEY = /^[a-z][a-z0-9_]{1,63}$/;

/** A field, as the API sees it. */
export interface FieldDefinition {
  id: string;
  fieldKey: string;
  label: string;
  section: string;
  dataType: string;
  isSystem: boolean;
  requiredToSave: boolean;
  requiredForPayroll: boolean;
  options: string[];
  defaultValue: unknown;
  helpText: string | null;
  /** A bigint, as a string: the API never hands out a number that may not fit. */
  sortOrder: string;
  showInList: boolean;
  showInExport: boolean;
  active: boolean;
}

/** One row of the system set, in the shape the seed writes it. */
export interface SystemFieldDefinition {
  fieldKey: string;
  label: string;
  section: string;
  dataType: string;
  requiredToSave: boolean;
  requiredForPayroll: boolean;
  options: string[];
  showInList: boolean;
  showInExport: boolean;
  sortOrder: number;
}

/**
 * THE SYSTEM SET.
 *
 * The fields the product reads by name. The order is the order the company
 * sees them in, and it is the same order (and the same rows) as the seed
 * block in migration 0077.
 */
export const SYSTEM_FIELD_DEFINITIONS: readonly SystemFieldDefinition[] = [
  {
    fieldKey: 'full_name',
    label: 'Full name',
    section: 'PERSONAL',
    dataType: 'TEXT',
    requiredToSave: true,
    requiredForPayroll: true,
    options: [],
    showInList: true,
    showInExport: true,
    sortOrder: 10,
  },
  {
    fieldKey: 'employee_code',
    label: 'Employee code',
    section: 'EMPLOYMENT',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: true,
    options: [],
    showInList: true,
    showInExport: true,
    sortOrder: 20,
  },
  {
    fieldKey: 'date_of_joining',
    label: 'Date of joining',
    section: 'EMPLOYMENT',
    dataType: 'DATE',
    requiredToSave: false,
    requiredForPayroll: true,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 30,
  },
  {
    fieldKey: 'date_of_birth',
    label: 'Date of birth',
    section: 'PERSONAL',
    dataType: 'DATE',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 40,
  },
  {
    fieldKey: 'gender',
    label: 'Gender',
    section: 'PERSONAL',
    dataType: 'SELECT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: ['MALE', 'FEMALE', 'OTHER'],
    showInList: false,
    showInExport: true,
    sortOrder: 50,
  },
  {
    fieldKey: 'location_id',
    label: 'Work location',
    section: 'EMPLOYMENT',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: true,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 60,
  },
  {
    fieldKey: 'father_name',
    label: "Father's name",
    section: 'PERSONAL',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 70,
  },
  {
    fieldKey: 'mobile',
    label: 'Mobile',
    section: 'PERSONAL',
    dataType: 'PHONE',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 80,
  },
  {
    fieldKey: 'email',
    label: 'Email',
    section: 'PERSONAL',
    dataType: 'EMAIL',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 90,
  },
  {
    fieldKey: 'employment_type',
    label: 'Employment type',
    section: 'EMPLOYMENT',
    dataType: 'SELECT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [
      'REGULAR',
      'APPRENTICE_NAPS',
      'APPRENTICE_NATS',
      'CONTRACT',
      'CONSULTANT',
      'INTERN',
    ],
    showInList: false,
    showInExport: true,
    sortOrder: 100,
  },
  {
    fieldKey: 'address',
    label: 'Address',
    section: 'ADDRESS',
    dataType: 'ADDRESS',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 110,
  },
  {
    fieldKey: 'pan',
    label: 'PAN',
    section: 'IDENTITY',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 120,
  },
  {
    fieldKey: 'uan',
    label: 'UAN',
    section: 'IDENTITY',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 130,
  },
  {
    fieldKey: 'esic_ip_number',
    label: 'ESIC number',
    section: 'IDENTITY',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 140,
  },
  {
    fieldKey: 'aadhaar_ref',
    label: 'Aadhaar',
    section: 'IDENTITY',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 150,
  },
  {
    fieldKey: 'pf_account_number',
    label: 'PF account number',
    section: 'IDENTITY',
    dataType: 'TEXT',
    requiredToSave: false,
    requiredForPayroll: false,
    options: [],
    showInList: false,
    showInExport: true,
    sortOrder: 160,
  },
];

const DEFINITION_COLUMNS = `
  id, field_key, label, section, data_type, is_system, required_to_save,
  required_for_payroll, options, default_value, help_text, sort_order,
  show_in_list, show_in_export, active
`;

/** A row as the API hands it out. */
function toDefinition(row: any): FieldDefinition {
  return {
    id: String(row.id),
    fieldKey: String(row.field_key),
    label: String(row.label),
    section: String(row.section),
    dataType: String(row.data_type),
    isSystem: Boolean(row.is_system),
    requiredToSave: Boolean(row.required_to_save),
    requiredForPayroll: Boolean(row.required_for_payroll),
    options: Array.isArray(row.options) ? row.options.map((option: unknown) => String(option)) : [],
    defaultValue: row.default_value ?? null,
    helpText: row.help_text === null || row.help_text === undefined ? null : String(row.help_text),
    sortOrder: String(row.sort_order),
    showInList: Boolean(row.show_in_list),
    showInExport: Boolean(row.show_in_export),
    active: Boolean(row.active),
  };
}

/**
 * Seed the system set for one tenant.
 *
 * Idempotent: the unique index on (tenant_id, field_key) is the arbiter, so
 * a tenant that already has the set is left exactly as it is - including the
 * labels a company has re-labelled. Re-seeding must never undo a company's
 * own choice, so nothing here is an UPDATE.
 *
 * The rows are the rows of `SYSTEM_FIELD_DEFINITIONS`, which is the same
 * list the migration (0077) seeds the tenants that existed when it ran.
 */
export async function seedSystemFieldDefinitions(
  client: pg.PoolClient,
  tenantId: string,
): Promise<number> {
  const values: unknown[] = [];
  const tuples = SYSTEM_FIELD_DEFINITIONS.map((definition, index) => {
    const base = index * 11 + 1;
    values.push(
      tenantId,
      definition.fieldKey,
      definition.label,
      definition.section,
      definition.dataType,
      definition.requiredToSave,
      definition.requiredForPayroll,
      JSON.stringify(definition.options),
      definition.showInList,
      definition.showInExport,
      definition.sortOrder,
    );
    return `($${base}, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, true, $${base + 5}, $${base + 6}, $${base + 7}::jsonb, $${base + 8}, $${base + 9}, $${base + 10})`;
  });
  const result = await client.query(
    `INSERT INTO employee_field_definitions
       (tenant_id, field_key, label, section, data_type, is_system,
        required_to_save, required_for_payroll, options, show_in_list, show_in_export, sort_order)
     VALUES ${tuples.join(', ')}
     ON CONFLICT (tenant_id, field_key) DO NOTHING`,
    values,
  );
  return result.rowCount ?? 0;
}

/**
 * Every definition of the tenant, active or not.
 *
 * A tenant that has never been seeded is seeded NOW: the same rows the
 * migration seeds for the tenants that existed when it ran. A company that
 * never opens the field screen still has the system set, and its employees
 * can carry custom values from the first day.
 */
export async function loadFieldDefinitions(
  client: pg.PoolClient,
  tenantId: string,
): Promise<FieldDefinition[]> {
  let rows = await client.query(
    `SELECT ${DEFINITION_COLUMNS} FROM employee_field_definitions
      WHERE tenant_id = $1
      ORDER BY sort_order, field_key`,
    [tenantId],
  );
  if (rows.rows.length === 0) {
    await seedSystemFieldDefinitions(client, tenantId);
    rows = await client.query(
      `SELECT ${DEFINITION_COLUMNS} FROM employee_field_definitions
        WHERE tenant_id = $1
        ORDER BY sort_order, field_key`,
      [tenantId],
    );
  }
  return rows.rows.map(toDefinition);
}

/**
 * The value of one field, checked against its type.
 *
 * The error names the FIELD and what was expected, because a company that
 * typed "42" into a date field needs to know which field and what shape,
 * not that "validation failed".
 */
function validateValue(definition: FieldDefinition, value: unknown): unknown {
  const key = definition.fieldKey;
  const options = definition.options;
  switch (definition.dataType) {
    case 'TEXT':
      if (typeof value !== 'string') {
        throw new ValidationError(`custom field "${key}" must be TEXT (a string)`);
      }
      return value;
    case 'NUMBER':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new ValidationError(`custom field "${key}" must be NUMBER (a number)`);
      }
      return value;
    case 'MONEY':
      // Money is paise, and paise are an INTEGER STRING: a number would
      // arrive as a float and a tenth of a paisa is not a thing.
      if (typeof value !== 'string' || !/^-?\d+$/.test(value)) {
        throw new ValidationError(`custom field "${key}" must be MONEY (an integer paise string)`);
      }
      return value;
    case 'DATE':
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
        throw new ValidationError(`custom field "${key}" must be DATE (YYYY-MM-DD)`);
      }
      return value;
    case 'SELECT':
      if (typeof value !== 'string' || !options.includes(value)) {
        throw new ValidationError(
          `custom field "${key}" must be SELECT (one of ${options.join(', ')})`,
        );
      }
      return value;
    case 'MULTISELECT':
      if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
        throw new ValidationError(`custom field "${key}" must be MULTISELECT (an array of options)`);
      }
      for (const item of value as string[]) {
        if (!options.includes(item)) {
          throw new ValidationError(
            `custom field "${key}" must be MULTISELECT (an array of ${options.join(', ')})`,
          );
        }
      }
      return value;
    case 'BOOLEAN':
      if (typeof value !== 'boolean') {
        throw new ValidationError(`custom field "${key}" must be BOOLEAN (true or false)`);
      }
      return value;
    case 'PHONE':
      if (typeof value !== 'string' || !/^[+\d][\d\s()-]{5,19}$/.test(value)) {
        throw new ValidationError(`custom field "${key}" must be PHONE (a phone number)`);
      }
      return value;
    case 'EMAIL':
      if (!isValidEmail(value)) {
        throw new ValidationError(`custom field "${key}" must be EMAIL (an email address)`);
      }
      return value;
    case 'ADDRESS':
      return validateAddress(value, `custom field "${key}"`);
    default:
      // A type the API does not know cannot be validated, and a value that
      // cannot be validated cannot be stored: an unchecked value in the bag
      // is how an untyped field became untyped in the first place.
      throw new ValidationError(
        `custom field "${key}" has an unsupported type (${definition.dataType})`,
      );
  }
}

/**
 * The custom values, checked against the company's own definitions.
 *
 * An unknown key is refused BY NAME: a company that writes "vehical_number"
 * instead of "vehicle_number" must be told, because a value nobody can read
 * is a value nobody will ever correct.
 *
 * A `null` value is a REMOVAL, not a value: the caller says "this employee
 * does not have that field any more", and the key is dropped.
 */
export function validateCustomFields(
  definitions: FieldDefinition[],
  values: unknown,
): Record<string, unknown> {
  if (values === undefined || values === null) return {};
  if (typeof values !== 'object' || Array.isArray(values)) {
    throw new ValidationError('customFields must be an object');
  }
  const byKey = new Map(definitions.map((definition) => [definition.fieldKey, definition]));
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values as Record<string, unknown>)) {
    const definition = byKey.get(key);
    if (!definition) {
      throw new ValidationError(`custom field "${key}" is not defined for this company`);
    }
    // A null value is a REMOVAL: it stays allowed even for a retired field,
    // because clearing a value nobody should hold any more is not writing one.
    if (value === null || value === undefined) continue;
    if (!definition.active) {
      throw new ValidationError(`custom field "${key}" is retired and cannot be set`);
    }
    out[key] = validateValue(definition, value);
  }
  return out;
}

/**
 * The fields the company says an employee may not be saved without.
 *
 * Only ACTIVE and CUSTOM fields: a system field is read from its own typed
 * column (and validated there), and a retired field is not asked for any
 * more.
 */
export function assertRequiredCustomFields(
  definitions: FieldDefinition[],
  values: Record<string, unknown>,
): void {
  for (const definition of definitions) {
    if (!definition.active || definition.isSystem) continue;
    if (!definition.requiredToSave) continue;
    const value = values[definition.fieldKey];
    if (value === undefined || value === null || value === '') {
      throw new ValidationError(`custom field "${definition.fieldKey}" is required`);
    }
  }
}

/**
 * The values of the fields the company may still see.
 *
 * A value of a RETIRED field is kept - it is the company's record - but it
 * is not handed out unless it is asked for: a screen that shows a field the
 * company retired shows the company a field it no longer has.
 */
export function visibleCustomFields(
  definitions: FieldDefinition[],
  values: Record<string, unknown>,
  includeInactive: boolean,
): Record<string, unknown> {
  const active = new Set(
    definitions.filter((definition) => includeInactive || definition.active).map((d) => d.fieldKey),
  );
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (active.has(key)) out[key] = value;
  }
  return out;
}

/**
 * The definition body, as the API accepts it.
 *
 * Strict: an unknown key is refused rather than ignored, because a company
 * that types "showInList" and is told nothing happened will type it again.
 */
function readDefinitionBody(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('body must be an object');
  }
  const input = body as Record<string, unknown>;
  const allowed = new Set([
    'fieldKey',
    'label',
    'section',
    'dataType',
    'requiredToSave',
    'requiredForPayroll',
    'options',
    'defaultValue',
    'helpText',
    'sortOrder',
    'showInList',
    'showInExport',
    'active',
  ]);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new ValidationError(`unknown key "${key}"`);
    }
  }
  return input;
}

function readFieldKey(value: unknown): string {
  const key = String(value ?? '').trim();
  if (!FIELD_KEY.test(key)) {
    throw new ValidationError('fieldKey must be lower-case, start with a letter, and be 2-64 characters');
  }
  return key;
}

function readLabel(value: unknown): string {
  const label = String(value ?? '').trim();
  if (label.length === 0) throw new ValidationError('label is required');
  if (label.length > 120) throw new ValidationError('label must be 120 characters or fewer');
  return label;
}

function readSection(value: unknown): string {
  const section = String(value ?? '').trim().toUpperCase();
  if (!(FIELD_SECTIONS as readonly string[]).includes(section)) {
    throw new ValidationError(`section must be one of ${FIELD_SECTIONS.join(', ')}`);
  }
  return section;
}

function readDataType(value: unknown): string {
  const dataType = String(value ?? '').trim().toUpperCase();
  if (!(FIELD_DATA_TYPES as readonly string[]).includes(dataType)) {
    throw new ValidationError(`dataType must be one of ${FIELD_DATA_TYPES.join(', ')}`);
  }
  return dataType;
}

function readOptions(value: unknown, dataType: string): string[] {
  if (value === undefined || value === null) {
    if (dataType === 'SELECT' || dataType === 'MULTISELECT') {
      throw new ValidationError(`options are required for a ${dataType} field`);
    }
    return [];
  }
  if (!Array.isArray(value) || value.some((option) => typeof option !== 'string')) {
    throw new ValidationError('options must be an array of strings');
  }
  const options = (value as string[]).map((option) => option.trim()).filter((option) => option.length > 0);
  if (new Set(options).size !== options.length) {
    throw new ValidationError('options must not repeat');
  }
  return options;
}

function readBoolean(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new ValidationError(`${field} must be boolean`);
  return value;
}

function readSortOrder(value: unknown, fallback: string): string {
  if (value === undefined || value === null) return fallback;
  const order = Number(value);
  if (!Number.isInteger(order) || order < 0) {
    throw new ValidationError('sortOrder must be a whole number of zero or more');
  }
  return String(order);
}

function readText(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text.length === 0 ? null : text;
}

/**
 * A field definition, as the company maintains it.
 *
 * The writes are ADMINISTRATION: the field set is a company-wide decision,
 * so it needs an unrestricted scope (no employee, no legal entity) - the
 * same rule the onboarding surface uses.
 */
@Injectable()
export class EmployeeFieldsService {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  /**
   * The company's fields.
   *
   * A retired field is hidden by default and shown when it is asked for:
   * the values stay, and the company decides when it stops seeing them.
   */
  async listDefinitions(
    tenantId: string,
    options: { includeInactive?: boolean } = {},
  ): Promise<FieldDefinition[]> {
    return this.db.withTenant(tenantId, async (client) => {
      const all = await loadFieldDefinitions(client, tenantId);
      return options.includeInactive ? all : all.filter((definition) => definition.active);
    });
  }

  /**
   * A field the company defines for itself.
   *
   * It is a CUSTOM field: the system set is the product's, and a company
   * does not get to add a second "Mobile" beside the one the code reads.
   */
  async createDefinition(context: TenantContext, body: unknown): Promise<FieldDefinition> {
    this.requireUnrestricted(context);
    const input = readDefinitionBody(body);
    const fieldKey = readFieldKey(input.fieldKey);
    const label = readLabel(input.label);
    const section = readSection(input.section);
    const dataType = readDataType(input.dataType);
    const options = readOptions(input.options, dataType);
    const helpText = readText(input.helpText);
    const sortOrder = readSortOrder(input.sortOrder, '0');
    const requiredToSave = readBoolean(input.requiredToSave, 'requiredToSave', false);
    const requiredForPayroll = readBoolean(input.requiredForPayroll, 'requiredForPayroll', false);
    const showInList = readBoolean(input.showInList, 'showInList', false);
    const showInExport = readBoolean(input.showInExport, 'showInExport', true);
    const active = readBoolean(input.active, 'active', true);
    const defaultValue = input.defaultValue ?? null;
    // A default value is a value like any other: it is checked against the
    // field's own type and option list before it is stored, or the first
    // employee to rely on it gets a value the field itself would refuse.
    if (defaultValue !== null) {
      validateValue(
        {
          id: '',
          fieldKey,
          label,
          section,
          dataType,
          isSystem: false,
          requiredToSave,
          requiredForPayroll,
          options,
          defaultValue: null,
          helpText,
          sortOrder,
          showInList,
          showInExport,
          active,
        },
        defaultValue,
      );
    }

    return this.db.withTenant(context.tenantId, async (client) => {
      let inserted;
      try {
        inserted = await client.query(
          `INSERT INTO employee_field_definitions
             (tenant_id, field_key, label, section, data_type, is_system,
              required_to_save, required_for_payroll, options, default_value, help_text,
              sort_order, show_in_list, show_in_export, active, created_by)
           VALUES ($1,$2,$3,$4,$5,false,$6,$7,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14,$15)
           RETURNING ${DEFINITION_COLUMNS}`,
          [
            context.tenantId,
            fieldKey,
            label,
            section,
            dataType,
            requiredToSave,
            requiredForPayroll,
            JSON.stringify(options),
            defaultValue === null ? null : JSON.stringify(defaultValue),
            helpText,
            sortOrder,
            showInList,
            showInExport,
            active,
            context.userId,
          ],
        );
      } catch (error) {
        if ((error as { code?: string }).code === '23505') {
          throw new ConflictException(`a field with the key "${fieldKey}" already exists`);
        }
        throw error;
      }
      const definition = toDefinition(inserted.rows[0]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_field.definition.created',
        entity: 'employee_field_definition',
        entityId: definition.id,
        before: null,
        after: {
          fieldKey: definition.fieldKey,
          label: definition.label,
          section: definition.section,
          dataType: definition.dataType,
          requiredToSave: definition.requiredToSave,
          requiredForPayroll: definition.requiredForPayroll,
          options: definition.options,
          sortOrder: definition.sortOrder,
          showInList: definition.showInList,
          showInExport: definition.showInExport,
          active: definition.active,
        },
      });
      return definition;
    });
  }

  /**
   * A change to a field.
   *
   * WHAT A SYSTEM FIELD MAY NOT HAVE
   *
   *   field_key   the key the values are stored under: it can never move
   *   data_type   the code reads a system field by name AND by type
   *   section     the same
   *
   * Everything else - the label, the help text, the requiredness, the order,
   * whether it shows in the list and in the export - is the company's, and
   * it may be changed at any time. A system field may be RETIRED, but it
   * may never be deleted: the values under it are the company's record.
   *
   * A custom field may change its type and its section only while nothing
   * holds a value under it: a value that was a date cannot become a number
   * after the fact.
   */
  async updateDefinition(
    context: TenantContext,
    fieldKey: string,
    body: unknown,
  ): Promise<FieldDefinition> {
    this.requireUnrestricted(context);
    const input = readDefinitionBody(body);
    if (input.fieldKey !== undefined && readFieldKey(input.fieldKey) !== fieldKey) {
      throw new ValidationError('fieldKey cannot be changed');
    }
    const key = readFieldKey(fieldKey);

    return this.db.withTenant(context.tenantId, async (client) => {
      const existing = await client.query(
        `SELECT ${DEFINITION_COLUMNS} FROM employee_field_definitions
          WHERE tenant_id = $1 AND field_key = $2`,
        [context.tenantId, key],
      );
      if (existing.rows.length === 0) throw new NotFoundException('field definition not found');
      const before = toDefinition(existing.rows[0]);

      let section = before.section;
      if (input.section !== undefined) {
        section = readSection(input.section);
        if (before.isSystem && section !== before.section) {
          throw new ValidationError('the section of a system field cannot be changed');
        }
      }
      let dataType = before.dataType;
      if (input.dataType !== undefined) {
        dataType = readDataType(input.dataType);
        if (before.isSystem && dataType !== before.dataType) {
          throw new ValidationError('the type of a system field cannot be changed');
        }
        if (!before.isSystem && dataType !== before.dataType) {
          const held = await client.query(
            `SELECT 1 FROM employees
              WHERE tenant_id = $1 AND custom_fields ? $2
              LIMIT 1`,
            [context.tenantId, key],
          );
          if (held.rows.length > 0) {
            throw new ValidationError(
              `the type of "${key}" cannot be changed while employees hold a value for it`,
            );
          }
        }
      }
      const options = input.options !== undefined ? readOptions(input.options, dataType) : before.options;
      if ((dataType === 'SELECT' || dataType === 'MULTISELECT') && options.length === 0) {
        throw new ValidationError(`options are required for a ${dataType} field`);
      }
      // A default value follows the same rule on the way in: it is checked
      // against the type and options the field will have after this update,
      // never stored as an unchecked value.
      let defaultValue = before.defaultValue;
      if (input.defaultValue !== undefined) {
        defaultValue = input.defaultValue;
        if (defaultValue !== null) {
          validateValue(
            { ...before, dataType, options },
            defaultValue,
          );
        }
      }
      const label = input.label !== undefined ? readLabel(input.label) : before.label;
      const helpText = input.helpText !== undefined ? readText(input.helpText) : before.helpText;
      const sortOrder =
        input.sortOrder !== undefined ? readSortOrder(input.sortOrder, before.sortOrder) : before.sortOrder;
      const requiredToSave = readBoolean(input.requiredToSave, 'requiredToSave', before.requiredToSave);
      const requiredForPayroll = readBoolean(
        input.requiredForPayroll,
        'requiredForPayroll',
        before.requiredForPayroll,
      );
      const showInList = readBoolean(input.showInList, 'showInList', before.showInList);
      const showInExport = readBoolean(input.showInExport, 'showInExport', before.showInExport);
      const active = readBoolean(input.active, 'active', before.active);

      const updated = await client.query(
        `UPDATE employee_field_definitions
            SET label = $3, section = $4, data_type = $5, options = $6::jsonb,
                help_text = $7, sort_order = $8, required_to_save = $9,
                required_for_payroll = $10, show_in_list = $11, show_in_export = $12,
                active = $13, default_value = $14::jsonb
          WHERE tenant_id = $1 AND field_key = $2
          RETURNING ${DEFINITION_COLUMNS}`,
        [
          context.tenantId,
          key,
          label,
          section,
          dataType,
          JSON.stringify(options),
          helpText,
          sortOrder,
          requiredToSave,
          requiredForPayroll,
          showInList,
          showInExport,
          active,
          defaultValue === null || defaultValue === undefined ? null : JSON.stringify(defaultValue),
        ],
      );
      const after = toDefinition(updated.rows[0]);
      await writeAuditLog(client, {
        tenantId: context.tenantId,
        actorId: context.userId,
        action: 'employee_field.definition.updated',
        entity: 'employee_field_definition',
        entityId: after.id,
        before: {
          fieldKey: before.fieldKey,
          label: before.label,
          section: before.section,
          dataType: before.dataType,
          requiredToSave: before.requiredToSave,
          requiredForPayroll: before.requiredForPayroll,
          options: before.options,
          sortOrder: before.sortOrder,
          showInList: before.showInList,
          showInExport: before.showInExport,
          active: before.active,
        },
        after: {
          fieldKey: after.fieldKey,
          label: after.label,
          section: after.section,
          dataType: after.dataType,
          requiredToSave: after.requiredToSave,
          requiredForPayroll: after.requiredForPayroll,
          options: after.options,
          sortOrder: after.sortOrder,
          showInList: after.showInList,
          showInExport: after.showInExport,
          active: after.active,
        },
      });
      return after;
    });
  }

  /**
   * The field set is a company-wide decision.
   *
   * An employee-bound session or one narrowed to a legal entity may not
   * change it: the same rule the onboarding surface uses, for the same
   * reason - a field set that differs per legal entity is not a field set.
   */
  private requireUnrestricted(context: TenantContext): void {
    if (context.employeeId) {
      throw new ForbiddenException('the employee field set requires an unrestricted scope');
    }
    if (Array.isArray(context.entityIds) && context.entityIds.length > 0) {
      throw new ForbiddenException('the employee field set requires an unrestricted scope');
    }
  }
}
