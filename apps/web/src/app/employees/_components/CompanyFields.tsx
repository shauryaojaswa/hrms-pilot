'use client';

/**
 * THE COMPANY'S OWN FIELDS, RENDERED.
 *
 * One control per data type, in the company's sections and order. A field's
 * requiredness comes from its definition: `requiredToSave` is marked on the
 * field (the API refuses the save without it, draft or not), and
 * `requiredForPayroll` is marked as needed for payroll - it blocks a full
 * save, never a draft.
 */

import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import type {
  CustomFieldValue,
  CustomFieldValues,
  EmployeeAddress,
  EmployeeAddressPart,
  FieldDefinition,
} from './types';
import { groupBySection, sectionLabel } from './fields';
import { customErrorKey } from './validation';
import { Checkbox } from './ui';

function hintFor(definition: FieldDefinition): string {
  const parts = [
    definition.helpText ?? undefined,
    definition.requiredToSave ? 'Required to save.' : undefined,
    definition.requiredForPayroll ? 'Needed for payroll.' : undefined,
  ].filter((part): part is string => !!part && part.length > 0);
  return parts.join(' ');
}

// ── Address ──────────────────────────────────────────────────────────────

const ADDRESS_FIELDS: { key: keyof EmployeeAddressPart; label: string; placeholder: string }[] = [
  { key: 'line1', label: 'Address line 1', placeholder: 'House / street' },
  { key: 'line2', label: 'Address line 2', placeholder: 'Area / landmark' },
  { key: 'city', label: 'City', placeholder: 'Mumbai' },
  { key: 'state', label: 'State', placeholder: 'Maharashtra' },
  { key: 'pincode', label: 'Pincode', placeholder: '400001' },
];

export interface AddressEditorProps {
  idPrefix: string;
  label: string;
  value: EmployeeAddress;
  onChange: (value: EmployeeAddress) => void;
  required?: boolean;
  hint?: string;
  error?: string;
}

/**
 * The address shape the API stores: permanent, present, and whether they are
 * the same. `present` is dropped when it is marked the same, so a stale copy
 * is never what gets printed on a form.
 */
export function AddressEditor({
  idPrefix,
  label,
  value,
  onChange,
  required,
  hint,
  error,
}: AddressEditorProps) {
  const same = value.sameAsPermanent === true;
  const setPart = (part: 'permanent' | 'present', key: keyof EmployeeAddressPart, text: string) => {
    onChange({ ...value, [part]: { ...(value[part] ?? {}), [key]: text } });
  };
  const part = (name: 'permanent' | 'present', title: string) => (
    <fieldset className="mb-3">
      <legend className="label">{title}</legend>
      <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
        {ADDRESS_FIELDS.map((field) => (
          <Field
            key={`${idPrefix}-${name}-${field.key}`}
            id={`${idPrefix}-${name}-${field.key}`}
            label={field.label}
            placeholder={field.placeholder}
            value={value[name]?.[field.key] ?? ''}
            onChange={(event) => setPart(name, field.key, event.target.value)}
            maxLength={200}
            autoComplete="off"
          />
        ))}
      </div>
    </fieldset>
  );

  return (
    <fieldset className="mb-3 rounded-lg border border-[var(--border)] p-3">
      <legend className="label px-1">
        {label}
        {required ? (
          <span aria-hidden className="ml-0.5 text-[var(--danger)]">
            *
          </span>
        ) : null}
      </legend>
      {part('permanent', 'Permanent address')}
      <Checkbox
        id={`${idPrefix}-same`}
        label="Present address is the same as permanent"
        checked={same}
        onChange={(event) =>
          onChange({
            ...value,
            sameAsPermanent: event.target.checked,
            present: event.target.checked ? undefined : (value.present ?? {}),
          })
        }
      />
      {!same && <div className="mt-3">{part('present', 'Present address')}</div>}
      {error && (
        <p className="mt-1 text-xs text-[var(--danger)]" role="alert">
          {error}
        </p>
      )}
      {hint && !error && <p className="mt-1 text-xs text-[var(--muted)]">{hint}</p>}
    </fieldset>
  );
}

// ── The form ─────────────────────────────────────────────────────────────

export interface CompanyFieldsFormProps {
  definitions: FieldDefinition[];
  values: CustomFieldValues;
  errors: Record<string, string>;
  onChange: (fieldKey: string, value: CustomFieldValue) => void;
}

export function CompanyFieldsForm({
  definitions,
  values,
  errors,
  onChange,
}: CompanyFieldsFormProps) {
  const groups = groupBySection(definitions.filter((definition) => definition.active && !definition.isSystem));
  if (groups.length === 0) return null;

  return (
    <div className="space-y-4">
      {groups.map((group) => (
        <section key={group.section} aria-labelledby={`section-${group.section}`}>
          <h2 id={`section-${group.section}`} className="mb-2 text-sm font-semibold">
            {sectionLabel(group.section)}
          </h2>
          <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
            {group.definitions.map((definition) => (
              <CompanyField
                key={definition.fieldKey}
                definition={definition}
                value={values[definition.fieldKey]}
                error={errors[customErrorKey(definition.fieldKey)]}
                onChange={(value) => onChange(definition.fieldKey, value)}
              />
            ))}
          </div>
        </section>
      ))}
    </div>
  );
}

function CompanyField({
  definition,
  value,
  error,
  onChange,
}: {
  definition: FieldDefinition;
  value: CustomFieldValue | undefined;
  error?: string;
  onChange: (value: CustomFieldValue) => void;
}) {
  const id = `custom-${definition.fieldKey}`;
  const hint = hintFor(definition);

  if (definition.dataType === 'BOOLEAN') {
    return (
      <div className="mb-3">
        <Checkbox
          id={id}
          label={definition.label}
          checked={value === true}
          onChange={(event) => onChange(event.target.checked)}
        />
        {error && <p className="mt-1 text-xs text-[var(--danger)]">{error}</p>}
        {hint && !error && <p className="mt-1 text-xs text-[var(--muted)]">{hint}</p>}
      </div>
    );
  }

  if (definition.dataType === 'MULTISELECT') {
    const chosen = Array.isArray(value) ? value.map(String) : [];
    const hintId = `${id}-hint`;
    return (
      <fieldset className="mb-3" aria-describedby={error || hint ? hintId : undefined}>
        <legend className="label">
          {definition.label}
          {definition.requiredToSave ? (
            <span aria-hidden className="ml-0.5 text-[var(--danger)]">
              *
            </span>
          ) : null}
        </legend>
        <div className="space-y-1.5">
          {definition.options.map((option, index) => (
            <Checkbox
              key={option}
              id={`${id}-${index}`}
              label={option}
              checked={chosen.includes(option)}
              onChange={(event) =>
                onChange(
                  event.target.checked
                    ? [...chosen, option]
                    : chosen.filter((item) => item !== option),
                )
              }
            />
          ))}
        </div>
        {error && (
          <p id={hintId} className="mt-1 text-xs text-[var(--danger)]">
            {error}
          </p>
        )}
        {hint && !error && (
          <p id={hintId} className="mt-1 text-xs text-[var(--muted)]">
            {hint}
          </p>
        )}
      </fieldset>
    );
  }

  if (definition.dataType === 'ADDRESS') {
    return (
      <div className="md:col-span-2">
        <AddressEditor
          idPrefix={id}
          label={definition.label}
          value={value && typeof value === 'object' && !Array.isArray(value) ? (value as EmployeeAddress) : {}}
          onChange={onChange}
          required={definition.requiredToSave}
          hint={hint}
          error={error}
        />
      </div>
    );
  }

  if (definition.dataType === 'SELECT') {
    return (
      <Field label={definition.label} hint={hint} error={error} required={definition.requiredToSave}>
        <Select
          options={[
            { value: '', label: 'Select…' },
            ...definition.options.map((option) => ({ value: option, label: option })),
          ]}
          value={typeof value === 'string' ? value : ''}
          onChange={(event) => onChange(event.target.value)}
        />
      </Field>
    );
  }

  const type =
    definition.dataType === 'DATE'
      ? 'date'
      : definition.dataType === 'NUMBER' || definition.dataType === 'MONEY'
        ? 'number'
        : definition.dataType === 'PHONE'
          ? 'tel'
          : definition.dataType === 'EMAIL'
            ? 'email'
            : 'text';

  return (
    <Field
      id={id}
      label={definition.label}
      type={type}
      step={
        definition.dataType === 'NUMBER'
          ? 'any'
          : definition.dataType === 'MONEY'
            ? '0.01'
            : undefined
      }
      value={typeof value === 'string' ? value : ''}
      onChange={(event) => onChange(event.target.value)}
      error={error}
      hint={hint}
      required={definition.requiredToSave}
      placeholder={definition.dataType === 'MONEY' ? 'In rupees, e.g. 5000' : undefined}
      autoComplete="off"
    />
  );
}
