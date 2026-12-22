'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { ErrorBanner } from '@/components/ui/ErrorBanner';
import { Field } from '@/components/ui/Field';
import { Select } from '@/components/ui/Select';
import { useToast } from '@/hooks/useToast';
import { api } from '@/lib/api';
import { errorMessage } from './errors';
import { paiseToRupeeInput, rupeesToPaise } from './money';
import type { TdsDeclaration, TdsFormValues } from './types';
import { MoneyField } from './ui';
import { validateTdsForm } from './validation';

function fromDeclaration(declaration: TdsDeclaration | null): TdsFormValues {
  return {
    regime: declaration?.regime ?? 'NEW',
    hraMonthlyRent: paiseToRupeeInput(declaration?.hraMonthlyRentPaise),
    hraCity: declaration?.hraCity ?? '',
    childrenCount: String(declaration?.childrenCount ?? 0),
    lta: paiseToRupeeInput(declaration?.annualClaims?.LTA),
    gift: paiseToRupeeInput(declaration?.annualClaims?.GIFT),
    medicalReimbursement: paiseToRupeeInput(declaration?.annualClaims?.MEDICAL_REIMBURSEMENT),
    section80C: paiseToRupeeInput(declaration?.section80CPaise),
    section80D: paiseToRupeeInput(declaration?.section80DPaise),
    section80CCD1B: paiseToRupeeInput(declaration?.section80CCD1BPaise),
    section80G: paiseToRupeeInput(declaration?.section80GPaise),
    section80TTA: paiseToRupeeInput(declaration?.section80TTAPaise),
    section80E: paiseToRupeeInput(declaration?.section80EPaise),
    section80GG: paiseToRupeeInput(declaration?.section80GGPaise),
    previousEmployerIncome: paiseToRupeeInput(declaration?.previousEmployerIncomePaise),
    previousEmployerTds: paiseToRupeeInput(declaration?.previousEmployerTdsPaise),
    annualEmployerNps: paiseToRupeeInput(declaration?.annualEmployerNpsPaise),
  };
}

function optionalPaise(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return rupeesToPaise(trimmed) ?? undefined;
}

function buildBody(values: TdsFormValues): Record<string, unknown> {
  const annualClaims: Record<string, string> = {};
  const lta = optionalPaise(values.lta);
  if (lta !== undefined) annualClaims.LTA = lta;
  const gift = optionalPaise(values.gift);
  if (gift !== undefined) annualClaims.GIFT = gift;
  const medical = optionalPaise(values.medicalReimbursement);
  if (medical !== undefined) annualClaims.MEDICAL_REIMBURSEMENT = medical;

  const body: Record<string, unknown> = {
    regime: values.regime,
    childrenCount: Number(values.childrenCount || '0'),
    annualClaims,
  };

  const money: [keyof TdsFormValues, string][] = [
    ['hraMonthlyRent', 'hraMonthlyRentPaise'],
    ['section80C', 'section80CPaise'],
    ['section80D', 'section80DPaise'],
    ['section80CCD1B', 'section80CCD1BPaise'],
    ['section80G', 'section80GPaise'],
    ['section80TTA', 'section80TTAPaise'],
    ['section80E', 'section80EPaise'],
    ['section80GG', 'section80GGPaise'],
    ['previousEmployerIncome', 'previousEmployerIncomePaise'],
    ['previousEmployerTds', 'previousEmployerTdsPaise'],
    ['annualEmployerNps', 'annualEmployerNpsPaise'],
  ];
  for (const [formKey, apiKey] of money) {
    const paise = optionalPaise(String(values[formKey]));
    if (paise !== undefined) body[apiKey] = paise;
  }
  if (values.hraCity.trim()) body.hraCity = values.hraCity.trim();
  return body;
}

export interface TdsFormProps {
  employeeId: string;
  initial: TdsDeclaration | null;
  onSaved: (declaration: TdsDeclaration) => void;
}

export function TdsForm({ employeeId, initial, onSaved }: TdsFormProps) {
  const toast = useToast();
  const [values, setValues] = useState<TdsFormValues>(() => fromDeclaration(initial));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [serverError, setServerError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const update = <K extends keyof TdsFormValues>(key: K, value: TdsFormValues[K]) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setServerError(null);
    const nextErrors = validateTdsForm(values);
    setErrors(nextErrors);
    const firstError = Object.keys(nextErrors)[0];
    if (firstError) {
      document.getElementById(firstError)?.focus();
      return;
    }

    setSaving(true);
    try {
      const saved = await api.post<TdsDeclaration>(
        `/v1/employees/${employeeId}/tds-declaration`,
        buildBody(values),
      );
      toast.push('TDS declaration saved', 'success');
      onSaved(saved);
    } catch (error) {
      setServerError(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate className="space-y-4">
      {serverError && <ErrorBanner message={serverError} />}

      <Card title="Regime" subtitle="Pick one; it changes which deductions the engine uses">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          <Select
            id="regime"
            label="Tax regime"
            options={[
              { value: 'NEW', label: 'New regime (default)' },
              { value: 'OLD', label: 'Old regime' },
            ]}
            value={values.regime}
            onChange={(e) => update('regime', e.target.value as TdsFormValues['regime'])}
          />
          <Field
            id="childrenCount"
            label="Children count"
            inputMode="numeric"
            value={values.childrenCount}
            onChange={(e) => update('childrenCount', e.target.value.replace(/\D/g, ''))}
            error={errors.childrenCount}
            hint="Used for education/hostel allowance exemption; 2 is the usual cap."
          />
        </div>
      </Card>

      <Card title="House rent allowance" subtitle="Only matters if you claim HRA">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-2">
          <MoneyField
            id="hraMonthlyRent"
            label="Monthly rent (₹)"
            value={values.hraMonthlyRent}
            onChange={(value) => update('hraMonthlyRent', value)}
            error={errors.hraMonthlyRent}
            hint="Rent actually paid per month; keep proof (receipts, landlord PAN above ₹1 lakh)."
          />
          <Field
            id="hraCity"
            label="City"
            value={values.hraCity}
            onChange={(e) => update('hraCity', e.target.value)}
            error={errors.hraCity}
            placeholder="Mumbai"
            hint="Delhi, Mumbai, Kolkata or Chennai is metro (50%); any other city is 40%."
          />
        </div>
      </Card>

      <Card title="Annual claims" subtitle="Reimbursements and exempt allowances">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
          <MoneyField
            id="lta"
            label="LTA claimed (₹)"
            value={values.lta}
            onChange={(value) => update('lta', value)}
            error={errors.lta}
            hint="Leave travel actually claimed; exemption needs travel proof."
          />
          <MoneyField
            id="gift"
            label="Gift exemption (₹)"
            value={values.gift}
            onChange={(value) => update('gift', value)}
            error={errors.gift}
            hint="Gifts above ₹5,000 a year are taxable; enter only the exempt part."
          />
          <MoneyField
            id="medicalReimbursement"
            label="Medical reimbursement (₹)"
            value={values.medicalReimbursement}
            onChange={(value) => update('medicalReimbursement', value)}
            error={errors.medicalReimbursement}
            hint="Bills reimbursed from the employer; capped by statute."
          />
        </div>
      </Card>

      <Card
        title="Chapter VI-A deductions"
        subtitle="Old regime only (employer NPS is allowed in both)"
      >
        {values.regime === 'NEW' && (
          <p className="mb-3 rounded-md border border-[var(--warning-border)] bg-[var(--warning-bg)] px-3 py-2 text-xs text-[var(--warning-text)]">
            The new regime ignores these claims except the employer NPS contribution. They are
            still saved so you can switch regime later.
          </p>
        )}
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
          <MoneyField
            id="section80C"
            label="80C (₹)"
            value={values.section80C}
            onChange={(value) => update('section80C', value)}
            error={errors.section80C}
            hint="PF, ELSS, life insurance, principal repaid; capped at ₹1.5 lakh."
          />
          <MoneyField
            id="section80D"
            label="80D (₹)"
            value={values.section80D}
            onChange={(value) => update('section80D', value)}
            error={errors.section80D}
            hint="Health insurance and preventive check-up; limits depend on age."
          />
          <MoneyField
            id="section80CCD1B"
            label="80CCD(1B) NPS (₹)"
            value={values.section80CCD1B}
            onChange={(value) => update('section80CCD1B', value)}
            error={errors.section80CCD1B}
            hint="Extra own NPS contribution, capped at ₹50,000 (old regime)."
          />
          <MoneyField
            id="section80G"
            label="80G donations (₹)"
            value={values.section80G}
            onChange={(value) => update('section80G', value)}
            error={errors.section80G}
            hint="Only approved funds; enter the eligible amount, not the receipt total."
          />
          <MoneyField
            id="section80TTA"
            label="80TTA savings interest (₹)"
            value={values.section80TTA}
            onChange={(value) => update('section80TTA', value)}
            error={errors.section80TTA}
            hint="Savings-account interest, capped at ₹10,000 (old regime)."
          />
          <MoneyField
            id="section80E"
            label="80E education loan (₹)"
            value={values.section80E}
            onChange={(value) => update('section80E', value)}
            error={errors.section80E}
            hint="Interest on an education loan, no cap, for 8 years."
          />
          <MoneyField
            id="section80GG"
            label="80GG rent (₹)"
            value={values.section80GG}
            onChange={(value) => update('section80GG', value)}
            error={errors.section80GG}
            hint="Rent paid when no HRA is received; capped by statute."
          />
        </div>
      </Card>

      <Card title="Previous employer and NPS" subtitle="Needed when joining mid-year">
        <div className="grid grid-cols-1 gap-x-4 md:grid-cols-3">
          <MoneyField
            id="previousEmployerIncome"
            label="Previous employer income (₹)"
            value={values.previousEmployerIncome}
            onChange={(value) => update('previousEmployerIncome', value)}
            error={errors.previousEmployerIncome}
            hint="Taxable salary from the earlier employer this financial year."
          />
          <MoneyField
            id="previousEmployerTds"
            label="Previous employer TDS (₹)"
            value={values.previousEmployerTds}
            onChange={(value) => update('previousEmployerTds', value)}
            error={errors.previousEmployerTds}
            hint="TDS already deducted by the earlier employer; credited against your tax."
          />
          <MoneyField
            id="annualEmployerNps"
            label="Employer NPS (₹)"
            value={values.annualEmployerNps}
            onChange={(value) => update('annualEmployerNps', value)}
            error={errors.annualEmployerNps}
            hint="Employer contribution under 80CCD(2), allowed in both regimes."
          />
        </div>
      </Card>

      <Button type="submit" loading={saving}>
        Save declaration
      </Button>
    </form>
  );
}
