'use client';

/**
 * THE COMPANY'S OWN FIELD SET, as the web reads it.
 *
 * A company says what an employee carries (O2). The manual form and the
 * employee detail page both render from the SAME definitions - one list, one
 * order, one set of labels - so a field the company added is in both places
 * or in neither.
 */

import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { paiseToRupeeInput } from '@/lib/money';
import type {
  CustomFieldValue,
  CustomFieldValues,
  EmployeeAddress,
  FieldDefinition,
} from './types';

/** The sections, in the order a company reads them. */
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

const SECTION_LABELS: Record<string, string> = {
  PERSONAL: 'Personal',
  ADDRESS: 'Address',
  IDENTITY: 'Identity and statutory',
  BANK: 'Bank',
  EMPLOYMENT: 'Employment',
  DOCUMENTS: 'Documents',
  SALARY: 'Salary',
  CUSTOM: 'Custom',
};

export function sectionLabel(section: string): string {
  return SECTION_LABELS[section] ?? section.charAt(0) + section.slice(1).toLowerCase();
}

/** The active fields a company defined itself - the ones the form renders. */
export function customDefinitions(definitions: FieldDefinition[]): FieldDefinition[] {
  return definitions.filter((definition) => definition.active && !definition.isSystem);
}

/** Group by section, keeping the API's sort order inside each section. */
export function groupBySection(
  definitions: FieldDefinition[],
): { section: string; definitions: FieldDefinition[] }[] {
  const bySection = new Map<string, FieldDefinition[]>();
  for (const definition of definitions) {
    const list = bySection.get(definition.section) ?? [];
    list.push(definition);
    bySection.set(definition.section, list);
  }
  const order = (section: string) => {
    const index = (FIELD_SECTIONS as readonly string[]).indexOf(section);
    return index === -1 ? FIELD_SECTIONS.length : index;
  };
  return [...bySection.entries()]
    .sort(([a], [b]) => order(a) - order(b) || a.localeCompare(b))
    .map(([section, list]) => ({
      section,
      definitions: [...list].sort(
        (a, b) => Number(a.sortOrder) - Number(b.sortOrder) || a.fieldKey.localeCompare(b.fieldKey),
      ),
    }));
}

export interface FieldDefinitionsState {
  definitions: FieldDefinition[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/**
 * The company's fields.
 *
 * `includeInactive` is for the detail page: a retired field's VALUES stay the
 * company's record, and the screen offers them behind "show retired fields".
 * The form never asks for them - a retired field cannot be set.
 */
export function useFieldDefinitions(includeInactive = false): FieldDefinitionsState {
  const [definitions, setDefinitions] = useState<FieldDefinition[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    api
      .get<{ items: FieldDefinition[] }>(
        `/v1/employee-fields${includeInactive ? '?includeInactive=true' : ''}`,
      )
      .then((res) => {
        if (cancelled) return;
        setDefinitions(res.items ?? []);
        setError(null);
      })
      .catch(() => {
        if (!cancelled) {
          setDefinitions([]);
          setError('The field set could not be loaded, so company-defined fields are hidden.');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [includeInactive, tick]);

  const reload = useCallback(() => setTick((value) => value + 1), []);
  return { definitions, loading, error, reload };
}

// ── Values ────────────────────────────────────────────────────────────────

const ADDRESS_PARTS = ['line1', 'line2', 'city', 'state', 'pincode'] as const;

export function isAddressValue(value: CustomFieldValue): value is EmployeeAddress {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when the value carries nothing a person could read. */
export function isEmptyFieldValue(value: CustomFieldValue | undefined): boolean {
  if (value === undefined || value === null) return true;
  if (typeof value === 'string') return value.trim().length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (typeof value === 'boolean') return false;
  // An address is empty when no part has a line in it.
  const address = value as EmployeeAddress;
  const parts = [address.permanent, address.present];
  return !parts.some((part) =>
    part ? ADDRESS_PARTS.some((key) => (part[key] ?? '').trim().length > 0) : false,
  );
}

/** The form value of one stored custom field, converted for its control. */
export function inputValueFor(definition: FieldDefinition, raw: unknown): CustomFieldValue {
  if (raw === undefined || raw === null) {
    if (definition.dataType === 'MULTISELECT') return [];
    if (definition.dataType === 'BOOLEAN') return false;
    if (definition.dataType === 'ADDRESS') return {};
    return '';
  }
  switch (definition.dataType) {
    case 'MONEY':
      // Stored as integer paise; typed in rupees.
      return paiseToRupeeInput(typeof raw === 'string' || typeof raw === 'number' ? raw : '');
    case 'NUMBER':
      return String(raw);
    case 'MULTISELECT':
      return Array.isArray(raw) ? raw.map(String) : [];
    case 'BOOLEAN':
      return raw === true;
    case 'ADDRESS':
      return typeof raw === 'object' && !Array.isArray(raw) ? (raw as EmployeeAddress) : {};
    default:
      return typeof raw === 'string' || typeof raw === 'number' ? String(raw) : '';
  }
}

/** The form values of an employee's stored custom fields. */
export function initialCustomValues(
  definitions: FieldDefinition[],
  stored: Record<string, unknown> | undefined,
): CustomFieldValues {
  const out: CustomFieldValues = {};
  for (const definition of definitions) {
    if (definition.isSystem) continue;
    const raw = stored?.[definition.fieldKey];
    // A field with no stored value is left ABSENT, not set to an empty
    // string: otherwise the company's default value could never apply.
    if (raw === undefined || raw === null) continue;
    out[definition.fieldKey] = inputValueFor(definition, raw);
  }
  return out;
}

/**
 * Fills in the company's DEFAULT values for fields the form has no value for
 * yet. A key that already exists - the employee's own value, or what the user
 * typed - is never overwritten.
 */
export function withDefaults(
  definitions: FieldDefinition[],
  values: CustomFieldValues,
): CustomFieldValues {
  let changed = false;
  const next = { ...values };
  for (const definition of definitions) {
    if (definition.isSystem || !definition.active) continue;
    if (definition.fieldKey in next) continue;
    if (definition.defaultValue === undefined || definition.defaultValue === null) continue;
    next[definition.fieldKey] = inputValueFor(definition, definition.defaultValue);
    changed = true;
  }
  return changed ? next : values;
}

export function displayFieldValue(definition: FieldDefinition, value: unknown): string {
  if (value === undefined || value === null || value === '') return '';
  switch (definition.dataType) {
    case 'BOOLEAN':
      return value === true ? 'Yes' : value === false ? 'No' : '';
    case 'MULTISELECT':
      return Array.isArray(value) ? value.join(', ') : String(value);
    case 'ADDRESS': {
      if (typeof value !== 'object' || Array.isArray(value)) return '';
      const address = value as EmployeeAddress;
      const part = address.present ?? address.permanent;
      if (!part) return '';
      return ADDRESS_PARTS.map((key) => part[key])
        .filter((item): item is string => !!item && item.trim().length > 0)
        .join(', ');
    }
    default:
      return String(value);
  }
}
