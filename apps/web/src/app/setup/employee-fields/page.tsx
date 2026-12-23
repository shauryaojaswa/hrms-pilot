'use client';

/**
 * THE COMPANY'S EMPLOYEE FIELD SET, EDITED IN THE UI.
 *
 * The system fields are the product's: they can be relabelled and marked
 * required, never renamed or retyped. Company-defined fields can be added,
 * marked required-to-save or required-for-payroll, and retired (active off —
 * values on existing employees are kept, never deleted).
 */
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { PageHeader } from '@/components/ui/PageHeader';
import { Select } from '@/components/ui/Select';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/Table';

type Def = {
  id: string;
  fieldKey: string;
  label: string;
  section: string;
  dataType: string;
  isSystem: boolean;
  requiredToSave: boolean;
  requiredForPayroll: boolean;
  options: string[];
  helpText: string | null;
  sortOrder: string | number;
  active: boolean;
};

const SECTIONS = [
  { value: 'PERSONAL', label: 'Personal' },
  { value: 'EMPLOYMENT', label: 'Employment' },
  { value: 'ADDRESS', label: 'Address' },
  { value: 'IDENTITY', label: 'Identity and statutory' },
  { value: 'BANK', label: 'Bank' },
  { value: 'DOCUMENTS', label: 'Documents' },
  { value: 'SALARY', label: 'Salary' },
  { value: 'CUSTOM', label: 'Custom' },
];

const DATA_TYPES = [
  'TEXT',
  'NUMBER',
  'MONEY',
  'DATE',
  'SELECT',
  'MULTISELECT',
  'BOOLEAN',
  'PHONE',
  'EMAIL',
].map((t) => ({ value: t, label: t }));

export default function EmployeeFieldDefinitionsPage() {
  const [items, setItems] = useState<Def[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [fieldKey, setFieldKey] = useState('');
  const [label, setLabel] = useState('');
  const [section, setSection] = useState('CUSTOM');
  const [dataType, setDataType] = useState('TEXT');
  const [optionsText, setOptionsText] = useState('');
  const [requiredToSave, setRequiredToSave] = useState(false);
  const [requiredForPayroll, setRequiredForPayroll] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get<{ items: Def[] }>('/v1/employee-fields?includeInactive=true');
      setItems(res.items ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Field definitions could not be loaded');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const create = async () => {
    setBusy(true);
    setError(null);
    try {
      const options = optionsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      await api.post('/v1/employee-fields', {
        fieldKey: fieldKey.trim().toLowerCase(),
        label: label.trim(),
        section,
        dataType,
        options: dataType === 'SELECT' || dataType === 'MULTISELECT' ? options : [],
        requiredToSave,
        requiredForPayroll,
      });
      setFieldKey('');
      setLabel('');
      setOptionsText('');
      setRequiredToSave(false);
      setRequiredForPayroll(false);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Field could not be created');
    } finally {
      setBusy(false);
    }
  };

  const patch = async (key: string, change: Record<string, unknown>) => {
    setError(null);
    try {
      await api.patch(`/v1/employee-fields/${key}`, change);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Field could not be updated');
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Employee fields"
        subtitle="What an employee record carries in your company. Required-to-save blocks saving until filled; required-for-payroll is marked for payroll."
      />

      {error && <ErrorBanner message={error} />}

      <Card title="Add a company field" subtitle="The key cannot be changed once employees hold values under it">
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
            <Field
              label="Field key"
              value={fieldKey}
              onChange={(e) => setFieldKey(e.target.value)}
              placeholder="blood_group"
              hint="Lower-case letters, digits and underscores; starts with a letter."
            />
            <Field label="Field label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Blood group" />
            <Select label="Field section" value={section} onChange={(e) => setSection(e.target.value)} options={SECTIONS} />
            <Select label="Field data type" value={dataType} onChange={(e) => setDataType(e.target.value)} options={DATA_TYPES} />
            {(dataType === 'SELECT' || dataType === 'MULTISELECT') && (
              <Field
                label="Options (comma separated)"
                value={optionsText}
                onChange={(e) => setOptionsText(e.target.value)}
                placeholder="A+, B+, O+"
              />
            )}
          </div>
          <div className="flex flex-wrap gap-6 text-sm">
            <label className="flex items-center gap-2">
              <input type="checkbox" checked={requiredToSave} onChange={(e) => setRequiredToSave(e.target.checked)} />
              <span>Required to save (new field)</span>
            </label>
            <label className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={requiredForPayroll}
                onChange={(e) => setRequiredForPayroll(e.target.checked)}
              />
              <span>Required for payroll (new field)</span>
            </label>
          </div>
          <Button
            loading={busy}
            disabled={!fieldKey.trim() || !label.trim()}
            onClick={() => void create()}
          >
            Create field
          </Button>
        </div>
      </Card>

      <Card title="All fields" subtitle={`${items.length} definitions, including retired ones`}>
        {loading ? (
          <p className="text-sm text-[var(--muted)]">Loading fields…</p>
        ) : (
          <div className="overflow-x-auto">
            <Table>
              <THead>
                <TR>
                  <TH>Key</TH>
                  <TH>Label</TH>
                  <TH>Section</TH>
                  <TH>Type</TH>
                  <TH>Kind</TH>
                  <TH>Required to save</TH>
                  <TH>Required for payroll</TH>
                  <TH>Active</TH>
                </TR>
              </THead>
              <TBody>
                {items.map((d) => (
                  <TR key={d.id}>
                    <TD className="mono">{d.fieldKey}</TD>
                    <TD>{d.label}</TD>
                    <TD>{d.section}</TD>
                    <TD>{d.dataType}</TD>
                    <TD>{d.isSystem ? 'System' : 'Company'}</TD>
                    <TD>
                      <input
                        type="checkbox"
                        aria-label={`Require ${d.label} to save`}
                        checked={d.requiredToSave}
                        disabled={d.isSystem && d.fieldKey === 'full_name'}
                        onChange={(e) => void patch(d.fieldKey, { requiredToSave: e.target.checked })}
                      />
                    </TD>
                    <TD>
                      <input
                        type="checkbox"
                        aria-label={`Require ${d.label} for payroll`}
                        checked={d.requiredForPayroll}
                        onChange={(e) => void patch(d.fieldKey, { requiredForPayroll: e.target.checked })}
                      />
                    </TD>
                    <TD>
                      {d.isSystem ? (
                        <span className="text-xs text-[var(--muted)]">Always</span>
                      ) : (
                        <input
                          type="checkbox"
                          aria-label={`Active ${d.label}`}
                          checked={d.active}
                          onChange={(e) => void patch(d.fieldKey, { active: e.target.checked })}
                        />
                      )}
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        )}
      </Card>
    </div>
  );
}
