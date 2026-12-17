'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { rupees } from '@/lib/format';
import { errorMessage } from './errors';
import { addPaise, comparePaise, halfPaise, rupeesToPaise } from './money';
import {
  EXEMPTION_OPTIONS,
  KIND_OPTIONS,
  ROUNDING_OPTIONS,
  SOURCE_OPTIONS,
  WAGE_CHARACTER_OPTIONS,
} from './options';
import type { ComponentDef, SalaryComponentRow, SalaryVersion } from './types';
import { Checkbox, MoneyField } from './ui';
import { todayIso, validateSalaryForm } from './validation';

let rowSeq = 0;

function makeRow(partial: Partial<SalaryComponentRow> = {}): SalaryComponentRow {
  rowSeq += 1;
  return {
    key: `row-${rowSeq}`,
    code: '',
    name: '',
    kind: 'EARNING',
    source: 'FIXED',
    formula: '',
    rounding: 'PAISE_HALF_UP',
    prorate: true,
    balancing: false,
    character: 'SPECIAL_ALLOWANCE',
    exemptUnder: 'NONE',
    monthlyRupees: '',
    ...partial,
  };
}

function initialRows(): SalaryComponentRow[] {
  return [
    makeRow({ code: 'BASIC', name: 'Basic', character: 'BASIC' }),
    makeRow({ code: 'HRA', name: 'House rent allowance', character: 'HRA', exemptUnder: 'HRA' }),
    makeRow({ code: 'SPECIAL_ALLOWANCE', name: 'Special allowance', character: 'SPECIAL_ALLOWANCE' }),
  ];
}

export interface SalaryVersionFormProps {
  employeeId: string;
  onCreated: (version: SalaryVersion) => void;
}

export function SalaryVersionForm({ employeeId, onCreated }: SalaryVersionFormProps) {
  const toast = useToast();
  const [rows, setRows] = useState<SalaryComponentRow[]>(initialRows);
  const [validFrom, setValidFrom] = useState(todayIso);
  const [ctcRupees, setCtcRupees] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const updateRow = (key: string, patch: Partial<SalaryComponentRow>) => {
    setRows((prev) => prev.map((row) => (row.key === key ? { ...row, ...patch } : row)));
    setErrors((prev) => {
      const next = { ...prev };
      for (const field of Object.keys(next)) if (field.startsWith(`row-${key}-`)) delete next[field];
      return next;
    });
  };

  const removeRow = (key: string) => {
    setRows((prev) => prev.filter((row) => row.key !== key));
  };

  // ── Live summary: exact BigInt paise, never floats ──────────────────────
  const fixed = rows.filter((row) => row.source === 'FIXED');
  const earningPaise = rows
    .filter((row) => row.kind === 'EARNING' && row.source === 'FIXED')
    .map((row) => rupeesToPaise(row.monthlyRupees));
  const deductionPaise = rows
    .filter((row) => row.kind === 'DEDUCTION' && row.source === 'FIXED')
    .map((row) => rupeesToPaise(row.monthlyRupees));
  const employerPaise = rows
    .filter((row) => row.kind === 'EMPLOYER' && row.source === 'FIXED')
    .map((row) => rupeesToPaise(row.monthlyRupees));

  const totalEarnings = addPaise(earningPaise);
  const totalDeductions = addPaise(deductionPaise);
  const totalEmployer = addPaise(employerPaise);
  const basicDa = addPaise(
    rows
      .filter(
        (row) =>
          row.source === 'FIXED' &&
          (row.character === 'BASIC' || row.character === 'DEARNESS_ALLOWANCE'),
      )
      .map((row) => rupeesToPaise(row.monthlyRupees)),
  );
  const halfEarnings = halfPaise(totalEarnings);
  const hasUnparsed = fixed.some(
    (row) => row.monthlyRupees.trim() !== '' && rupeesToPaise(row.monthlyRupees) === null,
  );
  const hasEmpty = fixed.some((row) => row.monthlyRupees.trim() === '');

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setServerError(null);
    const nextErrors = validateSalaryForm({ validFrom, ctcRupees, rows });
    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      document.getElementById(firstError)?.focus();
      return;
    }

    const components: ComponentDef[] = rows.map((row) => {
      const def: ComponentDef = {
        code: row.code.trim().toUpperCase(),
        name: row.name.trim(),
        kind: row.kind,
        source: row.source,
        rounding: row.rounding,
        prorate: row.prorate,
        balancing: row.balancing,
        character: row.character,
        exemptUnder: row.exemptUnder,
      };
      if (row.source === 'FORMULA') def.formula = row.formula.trim();
      return def;
    });

    // RUPEES (UI) → INTEGER PAISE STRING (API). The only conversion point.
    const monthly: Record<string, string> = {};
    for (const row of rows) {
      if (row.source !== 'FIXED') continue;
      const paise = rupeesToPaise(row.monthlyRupees);
      if (paise !== null) monthly[row.code.trim().toUpperCase()] = paise;
    }
    const ctcPaise = rupeesToPaise(ctcRupees);

    setSaving(true);
    try {
      const created = await api.post<SalaryVersion>(
        `/v1/employees/${employeeId}/salary-versions`,
        { ctcPaise, components: { components, monthly }, validFrom },
      );
      toast.push('Salary version added', 'success');
      onCreated(created);
    } catch (error) {
      setServerError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      <Card title="New salary version" subtitle="Saving closes the previous open version the day before">
        {serverError && <ErrorBanner message={serverError} />}

        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          <Field
            id="validFrom"
            label="Valid from"
            type="date"
            value={validFrom}
            onChange={(e) => setValidFrom(e.target.value)}
            error={errors.validFrom}
          />
          <MoneyField
            id="ctcRupees"
            label="CTC (₹)"
            value={ctcRupees}
            onChange={setCtcRupees}
            error={errors.ctcRupees}
            hint="Recorded on the version; the monthly components drive payroll."
          />
        </div>

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Components</h3>
          <Button type="button" size="sm" variant="secondary" onClick={() => setRows((prev) => [...prev, makeRow()])}>
            Add component
          </Button>
        </div>
        {errors.components && <p className="text-xs text-[var(--danger)]">{errors.components}</p>}

        <div className="mt-3 space-y-3">
          {rows.map((row, index) => (
            <div key={row.key} className="rounded-lg border border-[var(--border)] p-3">
              <div className="mb-2 flex items-center justify-between gap-2">
                <span className="text-xs font-semibold uppercase tracking-wide text-[var(--muted)]">
                  Component {index + 1}
                </span>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => removeRow(row.key)}
                  disabled={rows.length === 1}
                >
                  Remove
                </Button>
              </div>

              <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2 lg:grid-cols-3">
                <Field
                  id={`row-${row.key}-code`}
                  label="Code"
                  value={row.code}
                  onChange={(e) => updateRow(row.key, { code: e.target.value.toUpperCase() })}
                  error={errors[`row-${row.key}-code`]}
                  placeholder="BASIC"
                  autoComplete="off"
                />
                <Field
                  id={`row-${row.key}-name`}
                  label="Name"
                  value={row.name}
                  onChange={(e) => updateRow(row.key, { name: e.target.value })}
                  error={errors[`row-${row.key}-name`]}
                  placeholder="Basic"
                  autoComplete="off"
                />
                <Select
                  id={`row-${row.key}-kind`}
                  label="Kind"
                  options={KIND_OPTIONS.map((o) => ({ ...o }))}
                  value={row.kind}
                  onChange={(e) => updateRow(row.key, { kind: e.target.value as SalaryComponentRow['kind'] })}
                />
                <Select
                  id={`row-${row.key}-source`}
                  label="Source"
                  options={SOURCE_OPTIONS.map((o) => ({ ...o }))}
                  value={row.source}
                  onChange={(e) => updateRow(row.key, { source: e.target.value as SalaryComponentRow['source'] })}
                />
                {row.source === 'FORMULA' ? (
                  <Field
                    id={`row-${row.key}-formula`}
                    label="Formula"
                    value={row.formula}
                    onChange={(e) => updateRow(row.key, { formula: e.target.value })}
                    error={errors[`row-${row.key}-formula`]}
                    placeholder="BASIC * 0.4"
                    hint="Expression over other component codes."
                    autoComplete="off"
                  />
                ) : (
                  <MoneyField
                    id={`row-${row.key}-monthly`}
                    label="Monthly amount (₹)"
                    value={row.monthlyRupees}
                    onChange={(value) => updateRow(row.key, { monthlyRupees: value })}
                    error={errors[`row-${row.key}-monthly`]}
                  />
                )}
                <Select
                  id={`row-${row.key}-rounding`}
                  label="Rounding"
                  options={ROUNDING_OPTIONS.map((o) => ({ ...o }))}
                  value={row.rounding}
                  onChange={(e) => updateRow(row.key, { rounding: e.target.value as SalaryComponentRow['rounding'] })}
                />
                <Select
                  id={`row-${row.key}-character`}
                  label="Wage character"
                  options={WAGE_CHARACTER_OPTIONS.map((o) => ({ ...o }))}
                  value={row.character}
                  onChange={(e) => updateRow(row.key, { character: e.target.value as SalaryComponentRow['character'] })}
                />
                <Select
                  id={`row-${row.key}-exempt`}
                  label="Exempt under"
                  options={EXEMPTION_OPTIONS.map((o) => ({ ...o }))}
                  value={row.exemptUnder}
                  onChange={(e) => updateRow(row.key, { exemptUnder: e.target.value as SalaryComponentRow['exemptUnder'] })}
                />
              </div>

              <div className="mt-1 flex flex-wrap gap-x-5 gap-y-2">
                <Checkbox
                  id={`row-${row.key}-prorate`}
                  label="Prorate"
                  hint="Apply LOP / part-month factor."
                  checked={row.prorate}
                  onChange={(e) => updateRow(row.key, { prorate: e.target.checked })}
                />
                <Checkbox
                  id={`row-${row.key}-balancing`}
                  label="Balancing"
                  hint="Absorbs the rounding residual."
                  checked={row.balancing}
                  onChange={(e) => updateRow(row.key, { balancing: e.target.checked })}
                />
              </div>
            </div>
          ))}
        </div>
      </Card>

      <Card title="Live summary" subtitle="Updates as you type; invalid amounts are excluded">
        <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
          <div className="card p-3">
            <div className="text-xs text-[var(--muted)]">Total earnings</div>
            <div className="mono text-lg font-semibold">{rupees(totalEarnings)}</div>
          </div>
          <div className="card p-3">
            <div className="text-xs text-[var(--muted)]">Total deductions</div>
            <div className="mono text-lg font-semibold">{rupees(totalDeductions)}</div>
          </div>
          <div className="card p-3">
            <div className="text-xs text-[var(--muted)]">Employer contributions</div>
            <div className="mono text-lg font-semibold">{rupees(totalEmployer)}</div>
          </div>
          <div className="card p-3">
            <div className="text-xs text-[var(--muted)]">Basic + DA</div>
            <div className="mono text-lg font-semibold">{rupees(basicDa)}</div>
          </div>
        </div>

        <div className="mt-3 text-sm" role="status">
          {totalEarnings === '0' ? (
            <p className="text-[var(--muted)]">Enter monthly amounts to preview the wage base.</p>
          ) : basicDa === '0' ? (
            <p className="text-[var(--warning)]">
              No BASIC or DA component yet. The wage base cannot be estimated.
            </p>
          ) : comparePaise(basicDa, halfEarnings) >= 0 ? (
            <p className="text-[var(--success)]">
              Basic+DA is {rupees(basicDa)}, at least 50% of earnings ({rupees(halfEarnings)}). The
              50% wages add-back should not trigger.
            </p>
          ) : (
            <p className="text-[var(--warning)]">
              Basic+DA is {rupees(basicDa)}, below 50% of earnings ({rupees(halfEarnings)}). The 50%
              wages add-back may apply.
            </p>
          )}
          {(hasUnparsed || hasEmpty) && (
            <p className="mt-1 text-xs text-[var(--muted)]">
              Some fixed components have empty or invalid amounts and are excluded from this
              preview.
            </p>
          )}
        </div>
      </Card>

      <Button type="submit" loading={saving}>
        Save salary version
      </Button>
    </form>
  );
}
