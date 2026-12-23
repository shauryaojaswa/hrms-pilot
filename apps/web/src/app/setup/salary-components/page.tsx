'use client';

/**
 * THE COMPANY'S SALARY COMPONENT CATALOGUE (O5).
 *
 * Lists the components in force and lets an admin add a component or create
 * a new effective-dated version of an existing one. Formula components are
 * checked against the catalogue's DAG on the server: a cycle or a reference
 * to a code that does not exist is refused with a 400 shown here verbatim.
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

type ComponentRow = {
  id: string;
  code: string;
  label: string;
  kind: 'EARNING' | 'DEDUCTION' | 'EMPLOYER';
  source: 'FIXED' | 'FORMULA';
  formula: string | null;
  rounding: string;
  prorate: boolean;
  balancing: boolean;
  character: string;
  exemptUnder: string;
  exportColumn: string | null;
  sortOrder: string;
  active: boolean;
  validFrom: string;
  validTo: string | null;
};

const CHARACTERS = [
  'BASIC',
  'DEARNESS_ALLOWANCE',
  'SPECIAL_ALLOWANCE',
  'HOUSE_ACCOMMODATION',
  'STATUTORY_BONUS',
  'CONVEYANCE',
  'SPECIAL_EXPENSE',
  'OVERTIME',
  'COMMISSION',
  'VARIABLE_PAY',
  'REIMBURSEMENT',
].map((v) => ({ value: v, label: v }));

const ROUNDINGS = ['PAISE_HALF_UP', 'PAISE_HALF_EVEN', 'RUPEE_HALF_UP', 'RUPEE_CEIL', 'RUPEE_FLOOR'].map(
  (v) => ({ value: v, label: v }),
);

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export default function SalaryComponentsSetupPage() {
  const [items, setItems] = useState<ComponentRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingCode, setEditingCode] = useState<string | null>(null);

  const [code, setCode] = useState('');
  const [label, setLabel] = useState('');
  const [kind, setKind] = useState<'EARNING' | 'DEDUCTION' | 'EMPLOYER'>('EARNING');
  const [source, setSource] = useState<'FIXED' | 'FORMULA'>('FIXED');
  const [formula, setFormula] = useState('');
  const [character, setCharacter] = useState('SPECIAL_ALLOWANCE');
  const [rounding, setRounding] = useState('PAISE_HALF_UP');
  const [prorate, setProrate] = useState(true);
  const [validFrom, setValidFrom] = useState(todayIso());

  const load = useCallback(async () => {
    try {
      const res = await api.get<{ items: ComponentRow[] }>('/v1/salary-components');
      setItems(res.items ?? []);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Components could not be loaded');
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const resetForm = () => {
    setEditingCode(null);
    setCode('');
    setLabel('');
    setFormula('');
    setSource('FIXED');
    setKind('EARNING');
    setCharacter('SPECIAL_ALLOWANCE');
  };

  const startVersion = (row: ComponentRow) => {
    setEditingCode(row.code);
    setCode(row.code);
    setLabel(row.label);
    setKind(row.kind);
    setSource(row.source);
    setFormula(row.formula ?? '');
    setCharacter(row.character);
    setRounding(row.rounding);
    setProrate(row.prorate);
    setValidFrom(todayIso());
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      const body: Record<string, unknown> = {
        label: label.trim(),
        kind,
        source,
        formula: source === 'FORMULA' ? formula.trim() : null,
        rounding,
        prorate,
        character,
        exemptUnder: 'NONE',
        validFrom,
      };
      if (!editingCode) {
        await api.post('/v1/salary-components', { ...body, code: code.trim().toUpperCase() });
      } else {
        await api.patch(`/v1/salary-components/${editingCode}`, body);
      }
      resetForm();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Component could not be saved');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="Salary components"
        subtitle="Your company's salary component vocabulary, effective-dated. A change creates a new version; history is never rewritten."
      />

      {error && <ErrorBanner message={error} />}

      <Card
        title={editingCode ? `New version of ${editingCode}` : 'Create component'}
        subtitle={editingCode ? `Effective from ${validFrom}; earlier versions close the day before` : 'Code cannot be changed later'}
        actions={
          editingCode ? (
            <Button size="sm" variant="secondary" onClick={resetForm}>
              Cancel edit
            </Button>
          ) : undefined
        }
      >
        <div className="space-y-3">
          <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
            <Field
              label="Component code"
              value={code}
              disabled={editingCode !== null}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="LUNCH_ALLOWANCE"
            />
            <Field label="Component label" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Lunch allowance" />
            <Select
              label="Component kind"
              value={kind}
              disabled={editingCode !== null}
              onChange={(e) => setKind(e.target.value as ComponentRow['kind'])}
              options={[
                { value: 'EARNING', label: 'Earning' },
                { value: 'DEDUCTION', label: 'Deduction' },
                { value: 'EMPLOYER', label: 'Employer contribution' },
              ]}
            />
            <Select
              label="Component source"
              value={source}
              onChange={(e) => setSource(e.target.value as ComponentRow['source'])}
              options={[
                { value: 'FIXED', label: 'Fixed monthly amount' },
                { value: 'FORMULA', label: 'Formula' },
              ]}
            />
            {source === 'FORMULA' && (
              <Field label="Formula" value={formula} onChange={(e) => setFormula(e.target.value)} placeholder="BASIC * 0.4" />
            )}
            <Select label="Component character" value={character} onChange={(e) => setCharacter(e.target.value)} options={CHARACTERS} />
            <Select label="Component rounding" value={rounding} onChange={(e) => setRounding(e.target.value)} options={ROUNDINGS} />
            <Field label="Component effective from" type="date" value={validFrom} onChange={(e) => setValidFrom(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={prorate} onChange={(e) => setProrate(e.target.checked)} />
            <span>Prorate with attendance (pro-rata for LOP days)</span>
          </label>
          <Button loading={busy} disabled={!code.trim() || !label.trim() || (source === 'FORMULA' && !formula.trim())} onClick={() => void submit()}>
            {editingCode ? 'Version component' : 'Create component'}
          </Button>
        </div>
      </Card>

      <Card title="Catalogue" subtitle={`${items.length} components in force`}>
        <div className="overflow-x-auto">
          <Table>
            <THead>
              <TR>
                <TH>Code</TH>
                <TH>Label</TH>
                <TH>Kind</TH>
                <TH>Source</TH>
                <TH>Formula</TH>
                <TH>Character</TH>
                <TH>Effective from</TH>
                <TH>Actions</TH>
              </TR>
            </THead>
            <TBody>
              {items.map((row) => (
                <TR key={row.id}>
                  <TD className="mono">{row.code}</TD>
                  <TD>{row.label}</TD>
                  <TD>{row.kind}</TD>
                  <TD>{row.source}</TD>
                  <TD className="mono">{row.formula ?? '—'}</TD>
                  <TD>{row.character}</TD>
                  <TD>{row.validFrom}</TD>
                  <TD>
                    <Button size="sm" variant="secondary" onClick={() => startVersion(row)}>
                      New version of {row.code}
                    </Button>
                  </TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </div>
      </Card>
    </div>
  );
}
